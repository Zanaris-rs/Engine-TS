import fs from 'fs';
import path from 'path';

/**
 * Every plugin seam in upstream engine files, and how many `@plugin-hook` markers each carries.
 * Seams are purely additive (an import line and a call line), so an upstream rebase can only ever
 * drop them, never silently corrupt them. Run this after every sync with upstream.
 *
 * Keep this list and PLUGINS.md in step when adding a seam.
 */
const SEAM_MANIFEST: { file: string; markers: number; hint: string }[] = [
    {
        file: 'src/network/game/client/handler/IdleTimerHandler.ts',
        markers: 2,
        hint: 'import Plugins, then `if (Plugins.onIdleTimer(player)) return true;` as the first line of handle()'
    },
    {
        file: 'src/engine/entity/Player.ts',
        markers: 2,
        hint: 'import Plugins, then `Plugins.onLogin(this);` at the end of onLogin(), just before `this.isActive = true;`'
    },
    {
        file: 'src/engine/World.ts',
        markers: 2,
        hint: 'import Plugins, then `Plugins.onCycle(this.currentTick);` as the first line inside the try in cycle()'
    },
    {
        // follower seams (API 1.6): npc config follower=yes, handled in src/plugins/NpcFollower.ts
        file: 'src/engine/entity/Npc.ts',
        markers: 4,
        hint: 'import NpcFollower; `if (NpcFollower.pathTo(this, this.target)) return;` in pathToTarget after the non-PathingEntity branch; `NpcFollower.pace(this);` after the moveSpeed reset in updateMovement; `if (NpcFollower.follow(this, player)) return;` after the type check in playerFollowMode'
    },
    {
        file: 'src/cache/config/NpcType.ts',
        markers: 2,
        hint: '`follower = false;` beside givechase, and decode opcode 215 as `this.follower = true;`'
    },
    {
        file: 'tools/pack/config/codecs/npc.ts',
        markers: 2,
        hint: "`if (key === 'follower') return parseBoolean(value);` first in parse(); encode `follower=yes` as server opcode 215 after regenrate"
    },
    {
        file: 'tools/unpack/config/SortNpc.ts',
        markers: 1,
        hint: '`follower: 215,` in SERVER_OPCODES'
    },
    {
        // packer seams (API 1.1): the packer reads scripts/plugins/_generated/build.json and nothing else
        file: 'tools/pack/script/Compiler.ts',
        markers: 3,
        hint: 'import readBuildPlan + scriptOverrideRoot; compile `scriptOverrideRoot(src, out) ?? `${src}/scripts`` as the source path; hash readBuildPlan(b.src).text into the script fingerprint'
    },
    {
        file: 'tools/pack/config/Configs.ts',
        markers: 5,
        hint: 'import from BuildPlan; wrap b.readText(file) in patchConfigText in encodeFile; mark changedPatchFiles dirty in packConfigs; store fp/plugin-plan after the type loop'
    },
    {
        // map seams (API 1.3): plugin squares, map patches, and their dirty tracking
        file: 'tools/pack/map/Maps.ts',
        markers: 5,
        hint: 'import from BuildPlan; compute changedPluginSquares before the square loop; `pluginSquareFile(b.src, xz) ?? maps/m${xz}.jm2` as the file; skip only when neither it nor pluginSquares changed; wrap b.readText(file) in patchMapText; store fp/plugin-maps at the end'
    },
    {
        // interface seams (API 1.4): interface overrides and plugin interface ids
        file: 'tools/pack/interface/Interfaces.ts',
        markers: 5,
        hint: "import interfaceFiles + pluginInterfaceIds from BuildPlan; wrap b.files('scripts', '.if') in interfaceFiles(b.src, ...) in declareInterfaces and packInterfaces; skip id allocation for plugin files with pluginInterfaceIds; drop u/if/ units for files no longer in the list"
    },
    {
        // sprite seam (API 1.4): plugin sprites in sprites/plugins/<plugin>/
        file: 'tools/pack/sprite/Images.ts',
        markers: 4,
        hint: "import mediaSprites from Sprites; build packMedia's name -> file map with mediaSprites(sprites); read each sprite with image(b, path.dirname(file), name)"
    },
    {
        file: 'tools/pack/media/VersionList.ts',
        markers: 1,
        hint: 'the map_index region loop runs mapX to 256, not 100, so squares from x 100 reach the client'
    },
    {
        // content seams: RuneScript triggers are single-owner, so core has to call the generated
        // dispatcher for plugins to react to login or logout at all
        file: '../content/scripts/login_logout/login.rs2',
        markers: 1,
        hint: '`~plugin_login;` in [login,_], ABOVE the tutorial branch - that branch ends in @start_tutorial, a tail jump, so anything after it never runs for new players'
    },
    {
        file: '../content/scripts/login_logout/logout.rs2',
        markers: 1,
        hint: '`~plugin_logout;` at the end of [logout,_]'
    },
    {
        // every death script gosubs npc_death, so one call here reaches all of them
        file: '../content/scripts/skill_combat/scripts/npc/npc_death.rs2',
        markers: 1,
        hint: '`~plugin_npc_death;` as the last line of [proc,npc_death], after npc_del'
    },
    {
        // upstream's own CI builds against the upstream engine with the CRC gate on, which no
        // longer matches once plugins add configs - by design
        file: '../content/.github/workflows/content.yml',
        markers: 3,
        hint: 'point "Clone Engine" at the fork (repository + ref), and add a "Configure the build" step writing build.verify false'
    }
];

const MARKER = '@plugin-hook';

function countMarkers(contents: string): number {
    return contents.split('\n').filter(line => line.includes(MARKER)).length;
}

let failed = false;

for (const seam of SEAM_MANIFEST) {
    const full = path.resolve(seam.file);

    if (!fs.existsSync(full)) {
        console.error(`MISSING FILE  ${seam.file}`);
        console.error('              upstream may have moved or deleted it - see PLUGINS.md');
        failed = true;
        continue;
    }

    const found = countMarkers(fs.readFileSync(full, 'utf8'));

    if (found === seam.markers) {
        console.log(`ok            ${seam.file} (${found}/${seam.markers})`);
        continue;
    }

    console.error(`SEAM LOST     ${seam.file} (${found}/${seam.markers} markers)`);
    console.error(`              re-add: ${seam.hint}`);
    failed = true;
}

if (failed) {
    console.error('\nOne or more plugin seams are missing. PLUGINS.md has the exact snippets.');
    process.exitCode = 1;
} else {
    console.log(`\nAll ${SEAM_MANIFEST.length} plugin seams present.`);
}
