import fs from 'fs';
import path from 'path';

/**
 * Plugin settings: what a server owner may tune without editing a plugin.
 *
 * One schema shape serves both tiers. An engine plugin reads its values at runtime through
 * `ctx.settings`; a content plugin's values are compiled into RuneScript constants
 * (`^<plugin>_<setting>`) by the content generator, because RuneScript cannot read server config.
 *
 * Values live in `data/config/plugins.json` under `settings.<plugin>.<key>`:
 *
 *     { "disabled": ["testkit"], "settings": { "kharzul": { "enrage_percent": 40 } } }
 *
 * Precedence, highest first: the setting's environment variable (if it names one), the
 * `settings` block, a legacy top-level key (for settings that predate the block), the default.
 * A value of the wrong type or out of range is reported and replaced by the default rather than
 * passed through, so a typo can never reach a running world as NaN.
 *
 * Dependency-free on purpose: the build tools import this.
 */
type Common = {
    description?: string;
    /** Environment variable that overrides the file, e.g. `PLUGIN_IDLE_TIMEOUT`. */
    env?: string;
    /** A top-level plugins.json key this setting used to live under. */
    legacyKey?: string;
};

export type IntSetting = Common & { type: 'int'; default: number; min?: number; max?: number };
export type BooleanSetting = Common & { type: 'boolean'; default: boolean };
export type StringSetting = Common & { type: 'string'; default: string };
export type SettingSpec = IntSetting | BooleanSetting | StringSetting;
export type SettingsSchema = Record<string, SettingSpec>;

export type SettingValue<T extends SettingSpec> = T extends IntSetting ? number : T extends BooleanSetting ? boolean : string;
export type SettingsOf<S extends SettingsSchema> = { readonly [K in keyof S]: SettingValue<S[K]> };

export type PluginsConfig = {
    disabled?: string[];
    settings?: Record<string, Record<string, unknown>>;
    [legacy: string]: unknown;
};

const SETTING_NAME = /^[a-z][a-z0-9_]*$/;

export function pluginsConfigPath(): string {
    return path.resolve('data/config/plugins.json');
}

/** Read plugins.json. A missing file is an empty config; a broken one is reported, not fatal. */
export function readPluginsConfig(file: string = pluginsConfigPath()): { config: PluginsConfig; problem?: string } {
    if (!fs.existsSync(file)) {
        return { config: {} };
    }

    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { config: {}, problem: `${file} is not a JSON object, ignoring it` };
        }
        return { config: parsed as PluginsConfig };
    } catch (err) {
        return { config: {}, problem: `${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}), ignoring it` };
    }
}

export function disabledPlugins(config: PluginsConfig): Set<string> {
    return new Set(Array.isArray(config.disabled) ? config.disabled.map(String) : []);
}

/** Problems with a schema itself - checked when a plugin is loaded or verified. */
export function validateSchema(schema: unknown): string[] {
    const problems: string[] = [];

    if (schema === undefined) {
        return problems;
    }
    if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
        return ['"settings" must be an object of name -> { type, default }'];
    }

    for (const [name, raw] of Object.entries(schema as Record<string, unknown>)) {
        if (!SETTING_NAME.test(name)) {
            problems.push(`setting "${name}" must be lowercase letters, digits and underscores - it becomes part of a constant`);
        }

        const spec = raw as Partial<SettingSpec> | null;
        if (spec === null || typeof spec !== 'object') {
            problems.push(`setting "${name}" must be an object`);
            continue;
        }

        if (spec.type !== 'int' && spec.type !== 'boolean' && spec.type !== 'string') {
            problems.push(`setting "${name}" has type "${String(spec.type)}" - use int, boolean or string`);
            continue;
        }

        const err = checkValue(spec as SettingSpec, spec.default);
        if (err) {
            problems.push(`setting "${name}" default ${err}`);
        }
    }

    return problems;
}

/** Why `value` is not acceptable for `spec`, or null when it is. */
function checkValue(spec: SettingSpec, value: unknown): string | null {
    switch (spec.type) {
        case 'int':
            if (typeof value !== 'number' || !Number.isInteger(value)) {
                return `must be a whole number, got ${JSON.stringify(value)}`;
            }
            if (spec.min !== undefined && value < spec.min) {
                return `must be at least ${spec.min}, got ${value}`;
            }
            if (spec.max !== undefined && value > spec.max) {
                return `must be at most ${spec.max}, got ${value}`;
            }
            return null;
        case 'boolean':
            return typeof value === 'boolean' ? null : `must be true or false, got ${JSON.stringify(value)}`;
        case 'string':
            return typeof value === 'string' ? null : `must be a string, got ${JSON.stringify(value)}`;
    }
}

/** Environment variables are always strings; coerce to the setting's type. */
function fromEnv(spec: SettingSpec, raw: string): unknown {
    switch (spec.type) {
        case 'int':
            return /^-?\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
        case 'boolean':
            return raw === 'true' || raw === '1' ? true : raw === 'false' || raw === '0' ? false : raw;
        case 'string':
            return raw;
    }
}

export function resolveSettings<S extends SettingsSchema>(plugin: string, schema: S | undefined, config: PluginsConfig, env: Record<string, string | undefined> = process.env): { values: SettingsOf<S>; problems: string[] } {
    const values: Record<string, unknown> = {};
    const problems: string[] = [];
    const block = config.settings?.[plugin] ?? {};

    for (const [name, spec] of Object.entries(schema ?? {})) {
        let value: unknown = spec.default;
        let source = 'default';

        if (spec.legacyKey !== undefined && config[spec.legacyKey] !== undefined) {
            value = config[spec.legacyKey];
            source = `plugins.json "${spec.legacyKey}"`;
        }
        if (block[name] !== undefined) {
            value = block[name];
            source = `plugins.json settings.${plugin}.${name}`;
        }
        if (spec.env !== undefined && env[spec.env] !== undefined && env[spec.env] !== '') {
            value = fromEnv(spec, env[spec.env]!);
            source = spec.env;
        }

        const err = checkValue(spec, value);
        if (err) {
            problems.push(`${plugin}.${name} from ${source} ${err}; using the default ${JSON.stringify(spec.default)}`);
            value = spec.default;
        }

        values[name] = value;
    }

    for (const name of Object.keys(block)) {
        if (!(name in (schema ?? {}))) {
            problems.push(`plugins.json sets ${plugin}.${name}, but ${plugin} has no such setting`);
        }
    }

    return { values: values as SettingsOf<S>, problems };
}
