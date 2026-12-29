import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { describe, it } from 'node:test';

import Environment from '#/util/Environment.js';
import { relabelOb2 } from '#tools/plugins/Ob2.js';
import { deriveRigMap } from '#tools/plugins/import/RigMap.js';

/**
 * The convincing test of a learned label map is a model both revisions have: translate the 377
 * copy and it should come out byte-identical to 289's own. Needs the 377-wip branch in the content
 * checkout, so it skips quietly where that is not fetched.
 */
const BRANCH = '377-wip';
const content = path.resolve(Environment.build.srcDir);

function hasBranch(): boolean {
    try {
        execFileSync('git', ['rev-parse', '--verify', '-q', `${BRANCH}:pack/model.pack`], { cwd: content, stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

const theirs = (p: string): Buffer => execFileSync('git', ['show', `${BRANCH}:${p}`], { cwd: content, maxBuffer: 1 << 26 });

describe('rig label map', { skip: !hasBranch() && `no ${BRANCH} branch in ${content}` }, () => {
    it('turns 377 worn models back into the 289 ones they share an id with', () => {
        const map = deriveRigMap(BRANCH, 'human');
        assert.ok(map.pairs > 100, `expected hundreds of shared worn models, found ${map.pairs}`);

        for (const [mine, other] of [
            ['models/human/man/head/man_head_coif.ob2', 'models/obj/obj_leather_cowl_manwear.ob2'],
            ['models/human/man/hands/man_hands_gloves.ob2', 'models/obj/obj_gauntlets_of_cooking_manwear.ob2']
        ]) {
            const file = path.join(content, mine);
            assert.ok(fs.existsSync(file), `${mine} has moved`);
            const translated = relabelOb2(theirs(other), map.vertex.map, map.face.map);
            assert.ok(translated.equals(fs.readFileSync(file)), `${other} relabelled should equal ${mine}`);
        }
    });

    it('learns the chathead rig separately', () => {
        const map = deriveRigMap(BRANCH, 'chathead');
        assert.ok(map.pairs > 50);
        // chathead labels are their own numbering: the human map would send 1 to 16
        assert.strictEqual(map.vertex.map.get(1), 1);
    });
});
