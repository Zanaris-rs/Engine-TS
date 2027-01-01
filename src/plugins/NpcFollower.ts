import NpcType from '#/cache/config/NpcType.js';
import { CoordGrid, Direction } from '#/engine/CoordGrid.js';
import { MoveRestrict } from '#/engine/entity/MoveRestrict.js';
import { MoveSpeed } from '#/engine/entity/MoveSpeed.js';
import type Npc from '#/engine/entity/Npc.js';
import type PathingEntity from '#/engine/entity/PathingEntity.js';
import type Player from '#/engine/entity/Player.js';
import { canTravel, findPath, findPathToEntity, isFlagged } from '#/engine/GameMap.js';
import { CollisionFlag, CollisionType } from '#/engine/routefinder/index.js';

/**
 * Followers: npc config `follower=yes` (plugin API 1.6).
 *
 * A plain npc in playerfollow mode chases the square its target stands on with naive steps. It walks
 * into walls, shuffles at random once it lands under them, and can't keep pace with a running
 * player, so a pet-like npc falls behind and has to be teleported up. A follower instead heads for
 * the open square beside its owner nearest itself (their last footstep on a near tie, and never a
 * square someone else stands on), finds its way there with the route finder players use, runs while
 * it is two or more squares from it, and stands still once it is beside them. Its combat paths use the same route finder, so a corner or a fence doesn't
 * strand it short of a fight.
 *
 * Npc.ts calls in through three seams (playerFollowMode, pathToTarget, updateMovement). Each returns
 * false for an npc that isn't a follower, which leaves upstream behaviour untouched. Only 1x1 npcs
 * are followers; a bigger npc with the flag keeps the upstream behaviour.
 */
const NpcFollower = {
    is(npc: Npc): boolean {
        return npc.width === 1 && npc.length === 1 && NpcType.get(npc.type).follower;
    },

    /** playerfollow mode for a follower. True when it handled the tick, movement included. */
    follow(npc: Npc, owner: Player): boolean {
        if (!NpcFollower.is(npc)) {
            return false;
        }

        const under = CoordGrid.intersects(npc.x, npc.z, 1, 1, owner.x, owner.z, owner.width, owner.length);

        // beside them already, on their side of any wall: stay put rather than shuffle round them
        // (unless it's standing in someone)
        if (!under && besideOpen(npc, owner) && !occupied(npc.level, npc.x, npc.z)) {
            npc.clearWaypoints();
            npc.stuckCounter = 0;
            npc.updateMovement();
            return true;
        }

        const spot = spotBeside(npc, owner);
        if (spot !== null) {
            walkTo(npc, spot.x, spot.z);
        }
        const moved = npc.updateMovement();

        // walled off from its owner (a river, a locked door): appear beside them, as a pet does
        if (!moved && CoordGrid.distanceTo(npc, owner) > 2) {
            if (++npc.stuckCounter >= 6) {
                npc.stuckCounter = 0;
                const beside = spotBeside(npc, owner);
                if (beside !== null) {
                    npc.teleport(beside.x, beside.z, owner.level);
                }
            }
        }
        return true;
    },

    /** A follower's way to whatever it fights or faces. True when it set the route. */
    pathTo(npc: Npc, target: PathingEntity): boolean {
        if (!NpcFollower.is(npc)) {
            return false;
        }

        if (CoordGrid.intersects(npc.x, npc.z, 1, 1, target.x, target.z, target.width, target.length)) {
            // under it: step out to the first open side
            const rules = movement(npc);
            if (rules === null) {
                return true;
            }
            for (const dir of [Direction.WEST, Direction.EAST, Direction.SOUTH, Direction.NORTH]) {
                const dx = CoordGrid.deltaX(dir);
                const dz = CoordGrid.deltaZ(dir);
                if (canTravel(npc.level, npc.x, npc.z, dx, dz, 1, rules.extraFlag, rules.collision)) {
                    npc.queueWaypoint(npc.x + dx, npc.z + dz);
                    return true;
                }
            }
            return true;
        }

        npc.queueWaypoints(findPathToEntity(npc.level, npc.x, npc.z, target.x, target.z, 1, target.width, target.length));
        return true;
    },

    /** Runs a follower that is two or more squares from the end of its route. */
    pace(npc: Npc): void {
        if (npc.moveSpeed !== MoveSpeed.WALK || !npc.hasWaypoints() || !NpcFollower.is(npc)) {
            return;
        }
        const dest = CoordGrid.unpackCoord(npc.waypoints[0]);
        if (CoordGrid.distanceToSW(npc, dest) >= 2) {
            npc.moveSpeed = MoveSpeed.RUN;
        }
    }
};

/** The collision an npc moves under, as PathingEntity works it out. Null if it can't move. */
function movement(npc: Npc): { collision: CollisionType; extraFlag: CollisionFlag } | null {
    const extraFlag: CollisionFlag = npc.blockWalkFlag();
    if (extraFlag === CollisionFlag.NULL) {
        return null;
    }
    switch (NpcType.get(npc.type).moverestrict) {
        case MoveRestrict.BLOCKED:
            return { collision: CollisionType.BLOCKED, extraFlag };
        case MoveRestrict.BLOCKED_NORMAL:
            return { collision: CollisionType.LINE_OF_SIGHT, extraFlag };
        case MoveRestrict.INDOORS:
            return { collision: CollisionType.INDOORS, extraFlag };
        case MoveRestrict.OUTDOORS:
            return { collision: CollisionType.OUTDOORS, extraFlag };
        case MoveRestrict.NOMOVE:
            return null;
        default:
            return { collision: CollisionType.NORMAL, extraFlag };
    }
}

/**
 * Where to stand: the open square beside its owner nearest the follower, so it never crosses round
 * them to reach the far side. On a near tie it takes the square they last stepped off (walking in
 * their footsteps), then a straight side before a corner. A square another npc or player stands on
 * comes last, so it doesn't stand inside the cook. Only squares the owner could step onto count,
 * never one on the far side of a wall. Null if every square round them is shut.
 */
function spotBeside(npc: Npc, owner: Player): { x: number; z: number } | null {
    const rules = movement(npc);
    if (rules === null) {
        return null;
    }

    let best: { x: number; z: number } | null = null;
    let bestScore = Number.MAX_SAFE_INTEGER;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dz === 0) {
                continue;
            }
            if (!canTravel(owner.level, owner.x, owner.z, dx, dz, 1, rules.extraFlag, rules.collision)) {
                continue;
            }
            const x = owner.x + dx;
            const z = owner.z + dz;
            let score = ((x - npc.x) * (x - npc.x) + (z - npc.z) * (z - npc.z)) * 4;
            if (dx !== 0 && dz !== 0) {
                score += 1;
            }
            if (x === owner.lastStepX && z === owner.lastStepZ) {
                score -= 3;
            }
            if (occupied(owner.level, x, z)) {
                score += 1000;
            }
            if (score < bestScore) {
                bestScore = score;
                best = { x, z };
            }
        }
    }
    return best;
}

/** Whether the follower stands next to its owner with nothing between them. */
function besideOpen(npc: Npc, owner: Player): boolean {
    const dx = npc.x - owner.x;
    const dz = npc.z - owner.z;
    if (npc.level !== owner.level || Math.abs(dx) > 1 || Math.abs(dz) > 1) {
        return false;
    }
    const rules = movement(npc);
    return rules !== null && canTravel(owner.level, owner.x, owner.z, dx, dz, 1, rules.extraFlag, rules.collision);
}

/** Whether another npc or a player stands on (x, z). A follower sets no collision of its own. */
function occupied(level: number, x: number, z: number): boolean {
    return isFlagged(x, z, level, CollisionFlag.NPC_OCC | CollisionFlag.PLAYER_OCC);
}

/** A route to (x, z): one route-finder search per new destination, a plain step when it's next door. */
function walkTo(npc: Npc, x: number, z: number): void {
    if (npc.x === x && npc.z === z) {
        npc.clearWaypoints();
        return;
    }
    if (npc.hasWaypoints()) {
        const dest = CoordGrid.unpackCoord(npc.waypoints[0]);
        if (dest.x === x && dest.z === z) {
            return;
        }
    }
    if (CoordGrid.distanceToSW(npc, { x, z }) === 1) {
        npc.queueWaypoint(x, z);
        return;
    }
    npc.queueWaypoints(findPath(npc.level, npc.x, npc.z, x, z));
}

export default NpcFollower;
