import assert from 'assert';
import { describe, it } from 'node:test';

import { PLUGIN_API_VERSION, isConstraint, satisfies } from '#/plugins/ApiVersion.js';
import { formatCoordLiteral, parseCoordLiteral } from '#/plugins/Coord.js';
import { disabledPlugins, resolveSettings, validateSchema, type SettingsSchema } from '#/plugins/Settings.js';

describe('api constraints', () => {
    it('caret keeps the major and accepts any later minor', () => {
        assert.ok(satisfies('1.0.0', '^1.0'));
        assert.ok(satisfies('1.4.2', '^1.2'));
        assert.ok(!satisfies('1.1.0', '^1.2'), 'older minor than asked for');
        assert.ok(!satisfies('2.0.0', '^1.0'), 'a new major is a breaking change');
    });

    it('supports >= and exact versions, and rejects what it does not understand', () => {
        assert.ok(satisfies('2.3.0', '>=1.0.0'));
        assert.ok(satisfies('1.2.3', '1.2.3'));
        assert.ok(!satisfies('1.2.4', '1.2.3'));
        assert.ok(!satisfies('1.0.0', '~1.0'), 'tilde is not supported, so it must not match');
        assert.ok(!isConstraint('~1.0'));
        assert.ok(!isConstraint('latest'));
        assert.ok(isConstraint('^1'));
    });

    it('this server satisfies the constraint the shipped plugins declare', () => {
        assert.ok(satisfies(PLUGIN_API_VERSION, '^1.0'));
    });
});

describe('coord literals', () => {
    it('reads level_mx_mz_lx_lz as absolute tiles', () => {
        // the Demonic Ruins lair: square 51,60, local 38,40
        assert.deepStrictEqual(parseCoordLiteral('0_51_60_38_40'), { level: 0, x: 51 * 64 + 38, z: 60 * 64 + 40 });
    });

    it('round-trips', () => {
        for (const literal of ['0_50_50_22_18', '1_47_53_0_63', '3_40_160_63_0']) {
            assert.strictEqual(formatCoordLiteral(parseCoordLiteral(literal)!), literal);
        }
    });

    it('rejects out-of-range and malformed literals', () => {
        for (const bad of ['4_50_50_0_0', '0_50_50_64_0', '0_50_50_0', '0,50,50,0,0', '']) {
            assert.strictEqual(parseCoordLiteral(bad), null, bad);
        }
    });
});

describe('settings schema', () => {
    it('accepts a well-formed schema', () => {
        assert.deepStrictEqual(
            validateSchema({
                rate: { type: 'int', default: 24, min: 1 },
                loud: { type: 'boolean', default: false },
                motd: { type: 'string', default: '' }
            }),
            []
        );
    });

    it('rejects bad names, unknown types and defaults outside their own bounds', () => {
        const problems = validateSchema({
            'Bad-Name': { type: 'int', default: 1 },
            colour: { type: 'colour', default: 'red' },
            rate: { type: 'int', default: 0, min: 1 },
            half: { type: 'int', default: 1.5 }
        });
        assert.strictEqual(problems.length, 4, problems.join('\n'));
    });
});

describe('settings resolution', () => {
    const schema = {
        rate: { type: 'int', default: 24, min: 1, env: 'TEST_RATE', legacyKey: 'oldRate' },
        loud: { type: 'boolean', default: false, env: 'TEST_LOUD' }
    } satisfies SettingsSchema;

    it('uses the defaults with no config', () => {
        const { values, problems } = resolveSettings('demo', schema, {}, {});
        assert.deepStrictEqual(values, { rate: 24, loud: false });
        assert.deepStrictEqual(problems, []);
    });

    it('takes env over the settings block over the legacy key', () => {
        const config = { oldRate: 5, settings: { demo: { rate: 7 } } };
        assert.strictEqual(resolveSettings('demo', schema, { oldRate: 5 }, {}).values.rate, 5);
        assert.strictEqual(resolveSettings('demo', schema, config, {}).values.rate, 7);
        assert.strictEqual(resolveSettings('demo', schema, config, { TEST_RATE: '9' }).values.rate, 9);
    });

    it('coerces env strings to the setting type', () => {
        assert.strictEqual(resolveSettings('demo', schema, {}, { TEST_LOUD: 'true' }).values.loud, true);
        assert.strictEqual(resolveSettings('demo', schema, {}, { TEST_LOUD: '0' }).values.loud, false);
    });

    it('falls back to the default on a bad value, and says so', () => {
        const { values, problems } = resolveSettings('demo', schema, { settings: { demo: { rate: 0 } } }, {});
        assert.strictEqual(values.rate, 24);
        assert.strictEqual(problems.length, 1);
        assert.match(problems[0], /at least 1/);
    });

    it('reports settings the plugin does not have, rather than ignoring a typo', () => {
        const { problems } = resolveSettings('demo', schema, { settings: { demo: { rtae: 3 } } }, {});
        assert.match(problems[0], /no such setting/);
    });

    it('reads the disabled list defensively', () => {
        assert.deepStrictEqual([...disabledPlugins({ disabled: ['a', 'b'] })], ['a', 'b']);
        assert.deepStrictEqual([...disabledPlugins({ disabled: 'a' as unknown as string[] })], []);
    });
});
