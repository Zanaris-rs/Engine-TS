import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it } from 'node:test';

import { makeBuildPlan, scriptOverrideRoot, serializePlan, PLAN_FILE, patchConfigText } from '#tools/plugins/BuildPlan.js';
import { applyPatches, parsePatchFile } from '#tools/plugins/ConfigPatches.js';
import { blankScripts, hashScript, splitScripts } from '#tools/plugins/Overrides.js';

const UPSTREAM = `[oploc1,_tree] @chop;

[label,chop]
mes("chop");
p_oploc(1);

// the slow part
[proc,chance](int $a)(int)
return($a);
`;

describe('script overrides', () => {
    it('splits a file into scripts, leaving trailing comments to the next one', () => {
        const blocks = splitScripts('w.rs2', UPSTREAM);
        assert.deepStrictEqual(
            blocks.map(b => [b.header, b.start, b.end]),
            [
                ['[oploc1,_tree]', 0, 1],
                ['[label,chop]', 2, 5],
                ['[proc,chance]', 7, 9]
            ]
        );
    });

    it('hashes ignore trailing whitespace but not content', () => {
        assert.strictEqual(hashScript('a  \nb\n\n'), hashScript('a\nb'));
        assert.notStrictEqual(hashScript('a\nb'), hashScript('a\nc'));
    });

    it('blanks a script and keeps every other line where it was', () => {
        const { text, missing } = blankScripts('w.rs2', UPSTREAM, new Set(['[label,chop]', '[label,gone]']));
        const lines = text.split('\n');
        assert.strictEqual(lines.length, UPSTREAM.split('\n').length);
        assert.strictEqual(lines[2], '');
        assert.strictEqual(lines[7], '[proc,chance](int $a)(int)');
        assert.deepStrictEqual(missing, ['[label,gone]']);
    });
});

describe('config patches', () => {
    const CONFIG = '[oak]\nlevel=15\nexp=375\n\n[willow]\nlevel=30\nexp=675\n';

    it('replaces a line in place and appends additions', () => {
        const { patches, errors } = parsePatchFile('p', 'p.patch', '[dbrow oak]\n- exp=375\n+ exp=400\n\n[dbrow willow]\n+ respawn=10\n');
        assert.deepStrictEqual(errors, []);
        assert.strictEqual(applyPatches(CONFIG, patches), '[oak]\nlevel=15\nexp=400\n\n[willow]\nlevel=30\nexp=675\nrespawn=10\n');
    });

    it('refuses a line upstream has changed', () => {
        const { patches } = parsePatchFile('p', 'p.patch:1', '[dbrow oak]\n- exp=999\n+ exp=1\n');
        assert.throws(() => applyPatches(CONFIG, patches), /no longer has "exp=999"/);
    });

    it('reports malformed lines with where they are', () => {
        const { errors } = parsePatchFile('p', 'p.patch', 'exp=1\n[nonsense oak]\n');
        assert.strictEqual(errors.length, 2);
        assert.match(errors[0], /p\.patch:1/);
    });
});

describe('build plan', () => {
    function content(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
        fs.mkdirSync(path.join(dir, 'scripts/skill/scripts'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'scripts/skill/configs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'scripts/skill/scripts/w.rs2'), UPSTREAM);
        fs.writeFileSync(path.join(dir, 'scripts/skill/configs/t.dbrow'), '[oak]\nexp=375\n');
        fs.mkdirSync(path.join(dir, 'scripts/plugins/mine/scripts'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'scripts/plugins/mine/configs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'scripts/plugins/mine/scripts/w.rs2'), '[label,chop]\nmes("mine");\n');
        fs.writeFileSync(path.join(dir, 'scripts/plugins/mine/configs/t.patch'), '[dbrow oak]\n- exp=375\n+ exp=400\n');
        return dir;
    }
    const hash = hashScript(splitScripts('w.rs2', UPSTREAM)[1].text);

    it('plans an override and a patch, then stages and patches for the packer', () => {
        const dir = content();
        const { plan, problems } = makeBuildPlan(dir, [{ name: 'mine', dir: path.join(dir, 'scripts/plugins/mine'), overrides: { '[label,chop]': hash } }]);
        assert.deepStrictEqual(problems, []);
        assert.strictEqual(plan.overrides[0].file, 'scripts/skill/scripts/w.rs2');
        assert.strictEqual(plan.patches[0].file, 'scripts/skill/configs/t.dbrow');

        fs.mkdirSync(path.dirname(path.join(dir, PLAN_FILE)), { recursive: true });
        fs.writeFileSync(path.join(dir, PLAN_FILE), serializePlan(plan));
        const out = path.join(dir, 'out');
        const root = scriptOverrideRoot(dir, out)!;
        const staged = fs.readFileSync(path.join(root, 'skill/scripts/w.rs2'), 'utf8');
        assert.ok(!staged.includes('mes("chop")'));
        assert.ok(staged.includes('[proc,chance]'));
        // the plugin's own script is mirrored like any other
        assert.ok(fs.existsSync(path.join(root, 'plugins/mine/scripts/w.rs2')));

        assert.strictEqual(patchConfigText(dir, 'scripts/skill/configs/t.dbrow', '[oak]\nexp=375\n'), '[oak]\nexp=400\n');
    });

    it('stops on a stale hash, a missing definition and a patch to nothing', () => {
        const dir = content();
        fs.writeFileSync(path.join(dir, 'scripts/plugins/mine/scripts/w.rs2'), '// nothing\n');
        fs.writeFileSync(path.join(dir, 'scripts/plugins/mine/configs/t.patch'), '[dbrow elm]\n+ exp=1\n');
        const { problems } = makeBuildPlan(dir, [{ name: 'mine', dir: path.join(dir, 'scripts/plugins/mine'), overrides: { '[label,chop]': '0000000000' } }]);
        assert.strictEqual(problems.length, 3);
        assert.match(problems[0], /changed/);
        assert.match(problems[1], /does not define it/);
        assert.match(problems[2], /no upstream dbrow config \[elm\]/);
    });

    it('compiles the real tree when nothing is overridden', () => {
        const dir = content();
        assert.strictEqual(scriptOverrideRoot(dir, path.join(dir, 'out')), null);
    });
});
