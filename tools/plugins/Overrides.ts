import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { hashInterface, upstreamInterfaces } from '#tools/plugins/PluginInterfaces.js';

/**
 * Script overrides (API 1.1): a plugin replaces one upstream RuneScript script, named by its
 * header, and defines its own version in its own files.
 *
 * Every trigger has exactly one owner, so the override cannot be a second definition: at build
 * time the packer compiles a copy of upstream's file with that one script blanked out, and
 * excludes the original. Upstream's file never changes in git.
 *
 * The manifest records a hash of upstream's script as the author last read it. When a revision
 * changes that script, the hash stops matching and the sync refuses, so an override is re-read
 * against the new upstream rather than silently replacing it.
 */

const HEADER = /^\[([a-z0-9_]+),([^\]]+)\]/;

export type ScriptBlock = {
    /** The header, lowercased, e.g. "[label,cut_tree]". */
    header: string;
    /** Content-relative path, e.g. "scripts/skill_woodcutting/scripts/woodcut.rs2". */
    file: string;
    /** First line of the block, 0-based. */
    start: number;
    /** One past the last line that belongs to it. */
    end: number;
    text: string;
};

/** Split one .rs2 file into its scripts. A script runs from its header to the next header. */
export function splitScripts(file: string, text: string): ScriptBlock[] {
    const lines = text.split(/\r?\n/);
    const starts: { header: string; line: number }[] = [];

    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(HEADER);
        if (m) {
            starts.push({ header: `[${m[1]},${m[2]}]`.toLowerCase(), line: i });
        }
    }

    return starts.map((s, i) => {
        let end = i + 1 < starts.length ? starts[i + 1].line : lines.length;
        // trailing blank and comment lines describe what follows, not this script
        while (end > s.line + 1 && (lines[end - 1].trim() === '' || lines[end - 1].trim().startsWith('//'))) {
            end--;
        }
        return { header: s.header, file, start: s.line, end, text: lines.slice(s.line, end).join('\n') };
    });
}

/** Ten hex digits of sha1 over the script with trailing whitespace dropped from each line. */
export function hashScript(text: string): string {
    const normal = text
        .split(/\r?\n/)
        .map(line => line.trimEnd())
        .join('\n')
        .trimEnd();
    return crypto.createHash('sha1').update(normal).digest('hex').substring(0, 10);
}

function walk(dir: string, out: string[]): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full, out);
        } else if (entry.name.endsWith('.rs2')) {
            out.push(full);
        }
    }
}

/** Every upstream script by header: the content tree's .rs2 files outside scripts/plugins. */
export function upstreamScripts(contentDir: string): Map<string, ScriptBlock> {
    const files: string[] = [];
    walk(path.join(contentDir, 'scripts'), files);

    const pluginsDir = path.join(contentDir, 'scripts', 'plugins') + path.sep;
    const index = new Map<string, ScriptBlock>();

    for (const full of files.sort()) {
        if (full.startsWith(pluginsDir)) {
            continue;
        }
        const rel = path.relative(contentDir, full).split(path.sep).join('/');
        for (const block of splitScripts(rel, fs.readFileSync(full, 'utf8'))) {
            index.set(block.header, block);
        }
    }

    return index;
}

/** The headers a plugin's own .rs2 files define. */
export function pluginScriptHeaders(pluginDir: string): Set<string> {
    const files: string[] = [];
    if (fs.existsSync(pluginDir)) {
        walk(pluginDir, files);
    }
    const headers = new Set<string>();
    for (const full of files) {
        for (const block of splitScripts(full, fs.readFileSync(full, 'utf8'))) {
            headers.add(block.header);
        }
    }
    return headers;
}

/**
 * Blank the named scripts out of one upstream file, keeping every other line where it was so
 * compiler diagnostics still point at the right line of the original.
 */
export function blankScripts(file: string, text: string, headers: Set<string>): { text: string; missing: string[] } {
    const lines = text.split(/\r?\n/);
    const blocks = splitScripts(file, text);
    const found = new Set<string>();

    for (const block of blocks) {
        if (!headers.has(block.header)) {
            continue;
        }
        found.add(block.header);
        for (let i = block.start; i < block.end; i++) {
            lines[i] = '';
        }
    }

    return { text: lines.join('\n'), missing: [...headers].filter(h => !found.has(h)) };
}

// npx tsx tools/plugins/Overrides.ts hash "[label,cut_tree]"   - print the hash to put in plugin.json
// npx tsx tools/plugins/Overrides.ts show "[label,cut_tree]"   - print upstream's script and where it lives
// npx tsx tools/plugins/Overrides.ts hash --interface prayer   - the same for an upstream interface (API 1.4)
// npx tsx tools/plugins/Overrides.ts show --interface prayer
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
    const { default: Environment } = await import('#/util/Environment.js');
    const contentDir = path.resolve(Environment.build.srcDir);
    const args = process.argv.slice(2);
    const command = args[0];
    const isInterface = args[1] === '--interface';
    const subject = isInterface ? args[2] : args[1];

    if ((command !== 'hash' && command !== 'show') || !subject) {
        console.error('usage: Overrides.ts hash|show "[trigger,subject]"\n       Overrides.ts hash|show --interface <name>');
        process.exit(1);
    }

    if (isInterface) {
        const name = subject.replace(/\.if$/, '').toLowerCase();
        const file = upstreamInterfaces(contentDir).get(name);
        if (!file) {
            console.error(`no upstream interface ${name}`);
            process.exit(1);
        }
        const text = fs.readFileSync(path.join(contentDir, file), 'utf8');
        if (command === 'hash') {
            console.log(`"${name}": "${hashInterface(text)}"`);
        } else {
            console.log(`// ${file}  hash ${hashInterface(text)}\n${text.trimEnd()}`);
        }
        process.exit(0);
    }

    const header = subject;
    const block = upstreamScripts(contentDir).get(header.toLowerCase());
    if (!block) {
        console.error(`no upstream script ${header}`);
        process.exit(1);
    }
    if (command === 'hash') {
        console.log(`"${block.header}": "${hashScript(block.text)}"`);
    } else {
        console.log(`// ${block.file}:${block.start + 1}  hash ${hashScript(block.text)}\n${block.text}`);
    }
}
