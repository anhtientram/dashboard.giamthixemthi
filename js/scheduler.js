// js/scheduler.js
// Constraint-based proctor scheduler with 6 rules + live quality auditor.

import { getSubjectPairKey, normalizeSubject, parseExamSubjects } from './subjects.js';

export const DEFAULT_RULES = {
  noRoomRepeat: true,
  noPairRepeat: true,
  avoidOwnSubject: true,
  avoidSameSubjectPair: true,
  balanceRoles: true,
  respectWeakHealth: true,
};

function createRng(seed) {
  let s = (seed >>> 0) || 123456789;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function shuffled(arr, rng) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pairKey(idA, idB) {
  return idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
}

export function getSessionActiveRooms(council, session) {
  const allRooms = council.rooms || [];
  if (Array.isArray(session.roomIds) && session.roomIds.length > 0) {
    const set = new Set(session.roomIds);
    const filtered = allRooms.filter((r) => set.has(r.id));
    if (filtered.length > 0) return filtered;
  }
  return allRooms;
}

/**
 * Determines which room indices get GT2 when proctors < 2 * rooms.
 * Spreads GT2 uniformly across rooms and shifts per session so every room gets periodic GT2 coverage.
 */
function selectGt2RoomIds(rooms, numGt2, sessionIdx, pinnedGt2RoomIds) {
  const m = rooms.length;
  const selected = new Set(pinnedGt2RoomIds);
  if (numGt2 <= selected.size) return selected;
  if (numGt2 >= m) {
    rooms.forEach((r) => selected.add(r.id));
    return selected;
  }

  const shift = m > 0 ? Math.floor((sessionIdx * m) / 4) % m : 0;
  // Generate evenly spaced candidate indices using Bresenham-like distribution
  const spacedIndices = [];
  const remainingNeeded = numGt2;
  for (let k = 0; k < remainingNeeded; k++) {
    const idx = (Math.floor((k * m) / remainingNeeded) + shift) % m;
    spacedIndices.push(idx);
  }
  for (const idx of spacedIndices) {
    if (selected.size >= numGt2) break;
    selected.add(rooms[idx].id);
  }
  // Fill any remaining if collision with pinned rooms occurred
  for (let offset = 0; offset < m && selected.size < numGt2; offset++) {
    const idx = (offset + shift) % m;
    selected.add(rooms[idx].id);
  }
  return selected;
}

/**
 * Audits an existing schedule against all 6 constraints and produces full per-teacher statistics.
 */
export function auditSchedule(council, schedule, rulesInput = {}) {
  const rules = { ...DEFAULT_RULES, ...rulesInput };
  const teachers = council.teachers || [];
  const sessions = council.sessions || [];
  const dutyMatrix = council.dutyMatrix || {};
  const teacherMap = new Map(teachers.map((t) => [t.id, t]));
  const roomMap = new Map((council.rooms || []).map((r) => [r.id, r]));

  const roomVisits = new Map(); // `${teacherId}|${roomId}` -> [sessionId...]
  const pairCounts = new Map(); // pairKey -> [sessionId...]

  const duplicateInSession = [];
  const roomRepeats = [];
  const pairRepeats = [];
  const ownSubjectGT1 = [];
  const ownSubjectGT2 = [];
  const sameSubjectPairs = [];
  const weakHealthViolations = [];
  const missingGT1 = [];

  const teacherStats = {};
  for (const t of teachers) {
    teacherStats[t.id] = {
      teacherId: t.id,
      gt1Count: 0,
      gt2Count: 0,
      gt3Count: 0,
      vpCount: 0,
      gsCount: 0,
      totalActive: 0,
      roomsBySession: {}, // sessionId -> { role, roomId, roomName }
    };
  }

  const sessDataMap = schedule?.sessions || {};

  sessions.forEach((sess) => {
    const sAssign = sessDataMap[sess.id] || { rooms: {}, gt3: [] };
    const examSubjKeys = new Set(parseExamSubjects(sess.subject));
    const activeRooms = getSessionActiveRooms(council, sess);
    const seenInSession = new Map(); // teacherId -> place label

    // Count VP / GS from dutyMatrix
    for (const t of teachers) {
      const mk = dutyMatrix[t.id]?.[sess.id] || '';
      if (mk === 'VP') {
        teacherStats[t.id].vpCount++;
        teacherStats[t.id].roomsBySession[sess.id] = { role: 'VP', roomId: null, roomName: 'VP' };
      } else if (mk === 'GS') {
        teacherStats[t.id].gsCount++;
        teacherStats[t.id].roomsBySession[sess.id] = { role: 'GS', roomId: null, roomName: 'Giám sát' };
      }
    }

    for (const rm of activeRooms) {
      const cell = sAssign.rooms?.[rm.id] || {};
      const gt1Id = cell.gt1 || null;
      const gt2Id = cell.gt2 || null;

      if (!gt1Id) {
        missingGT1.push({ sessionId: sess.id, sessionName: sess.subject, roomId: rm.id, roomName: rm.name });
      }

      const checkTeacherInRoom = (tId, role) => {
        if (!tId || !teacherMap.has(tId)) return;
        const t = teacherMap.get(tId);
        const st = teacherStats[tId];
        if (role === 'GT1') st.gt1Count++;
        else st.gt2Count++;
        st.totalActive++;
        st.roomsBySession[sess.id] = { role, roomId: rm.id, roomName: rm.name };

        if (seenInSession.has(tId)) {
          duplicateInSession.push({
            sessionId: sess.id,
            sessionName: sess.subject,
            teacherId: tId,
            places: [seenInSession.get(tId), `${rm.name} (${role})`],
          });
        } else {
          seenInSession.set(tId, `${rm.name} (${role})`);
        }

        // Room repeat tracking
        const rvKey = `${tId}|${rm.id}`;
        if (!roomVisits.has(rvKey)) roomVisits.set(rvKey, []);
        roomVisits.get(rvKey).push(sess.id);

        // Weak health check
        if (t.healthLimited && Array.isArray(t.allowedRooms) && t.allowedRooms.length > 0) {
          if (!t.allowedRooms.includes(rm.id)) {
            weakHealthViolations.push({
              sessionId: sess.id,
              sessionName: sess.subject,
              roomId: rm.id,
              roomName: rm.name,
              teacherId: tId,
            });
          }
        }

        // Own subject check
        const tSubjKey = normalizeSubject(t.subject);
        if (tSubjKey && examSubjKeys.has(tSubjKey)) {
          const item = {
            sessionId: sess.id,
            sessionName: sess.subject,
            roomId: rm.id,
            roomName: rm.name,
            teacherId: tId,
            subject: t.subject,
          };
          if (role === 'GT1') ownSubjectGT1.push(item);
          else ownSubjectGT2.push(item);
        }
      };

      checkTeacherInRoom(gt1Id, 'GT1');
      checkTeacherInRoom(gt2Id, 'GT2');

      if (gt1Id && gt2Id && teacherMap.has(gt1Id) && teacherMap.has(gt2Id)) {
        const pk = pairKey(gt1Id, gt2Id);
        if (!pairCounts.has(pk)) pairCounts.set(pk, []);
        pairCounts.get(pk).push(sess.id);

        const t1 = teacherMap.get(gt1Id);
        const t2 = teacherMap.get(gt2Id);
        const s1 = getSubjectPairKey(t1.subject);
        const s2 = getSubjectPairKey(t2.subject);
        if (s1.key && s1.key === s2.key) {
          sameSubjectPairs.push({
            sessionId: sess.id,
            sessionName: sess.subject,
            roomId: rm.id,
            roomName: rm.name,
            gt1Id,
            gt2Id,
            subject: t1.subject,
            isGenericRole: s1.isGenericRole,
          });
        }
      }
    }

    for (const gt3Id of sAssign.gt3 || []) {
      if (!teacherMap.has(gt3Id)) continue;
      const st = teacherStats[gt3Id];
      st.gt3Count++;
      st.totalActive++;
      st.roomsBySession[sess.id] = { role: 'GT3', roomId: null, roomName: 'Hành lang / Dự bị' };
      if (seenInSession.has(gt3Id)) {
        duplicateInSession.push({
          sessionId: sess.id,
          sessionName: sess.subject,
          teacherId: gt3Id,
          places: [seenInSession.get(gt3Id), 'GT3'],
        });
      } else {
        seenInSession.set(gt3Id, 'GT3');
      }
    }
  });

  for (const [rvKey, sessIds] of roomVisits.entries()) {
    if (sessIds.length > 1) {
      const [teacherId, roomId] = rvKey.split('|');
      roomRepeats.push({
        teacherId,
        roomId,
        roomName: roomMap.get(roomId)?.name || roomId,
        sessions: sessIds,
      });
    }
  }

  for (const [pk, sessIds] of pairCounts.entries()) {
    if (sessIds.length > 1) {
      const [teacherA, teacherB] = pk.split('|');
      pairRepeats.push({ teacherA, teacherB, sessions: sessIds });
    }
  }

  // Role fairness spread among teachers who have >= 1 active session
  const activeStats = Object.values(teacherStats).filter((st) => st.totalActive > 0);
  let gt2Spread = 0;
  let gt1Spread = 0;
  if (activeStats.length > 0) {
    // Compare normalized ratio gt2Count / totalActive or raw gt2Count among teachers with same totalActive
    const gt2Vals = activeStats.map((s) => s.gt2Count);
    const gt1Vals = activeStats.map((s) => s.gt1Count);
    gt2Spread = Math.max(...gt2Vals) - Math.min(...gt2Vals);
    gt1Spread = Math.max(...gt1Vals) - Math.min(...gt1Vals);
  }

  const hasCritical =
    duplicateInSession.length > 0 ||
    missingGT1.length > 0 ||
    (rules.respectWeakHealth && weakHealthViolations.length > 0) ||
    (rules.noRoomRepeat && roomRepeats.length > 0) ||
    (rules.noPairRepeat && pairRepeats.length > 0);

  return {
    duplicateInSession,
    missingGT1,
    roomRepeats,
    pairRepeats,
    ownSubjectGT1,
    ownSubjectGT2,
    sameSubjectPairs,
    weakHealthViolations,
    teacherStats,
    gt1Spread,
    gt2Spread,
    hasCritical,
  };
}

/**
 * Main automated scheduler.
 * Runs 8 multi-start constructive + 2-opt local search passes and returns the lowest-cost schedule.
 */
export function scheduleCouncil(council, options = {}) {
  const rules = { ...DEFAULT_RULES, ...(options.rules || {}) };
  const baseSeed = Number(options.seed) || Date.now();
  const restarts = options.restarts || 8;

  const teachers = council.teachers || [];
  const sessions = council.sessions || [];
  const dutyMatrix = council.dutyMatrix || {};
  const pins = council.pins || {};
  const teacherMap = new Map(teachers.map((t) => [t.id, t]));

  // Precompute active pool & slots per session
  const sessionInfos = sessions.map((sess, sIdx) => {
    const rooms = getSessionActiveRooms(council, sess);
    const roomIndexMap = new Map(rooms.map((r, i) => [r.id, i]));
    const activeTeachers = teachers.filter((t) => (dutyMatrix[t.id]?.[sess.id] || '') === 'x');
    const sessPins = pins[sess.id] || {};

    // Collect pinned teachers & pinned GT2 rooms
    const pinnedTeacherIds = new Set();
    const pinnedGt2RoomIds = new Set();
    for (const rm of rooms) {
      const p = sessPins[rm.id];
      if (!p) continue;
      if (p.gt1 && activeTeachers.some((t) => t.id === p.gt1)) {
        pinnedTeacherIds.add(p.gt1);
      }
      if (p.gt2 && activeTeachers.some((t) => t.id === p.gt2)) {
        pinnedTeacherIds.add(p.gt2);
        pinnedGt2RoomIds.add(rm.id);
      }
    }

    const m = rooms.length;
    const pCount = activeTeachers.length;
    let numGt2 = 0;
    let numGt3 = 0;
    if (pCount > m && pCount <= 2 * m) {
      numGt2 = pCount - m;
    } else if (pCount > 2 * m) {
      numGt2 = m;
      numGt3 = pCount - 2 * m;
    }

    const gt2RoomIds = selectGt2RoomIds(rooms, numGt2, sIdx, pinnedGt2RoomIds);

    // Build slot list for this session:
    // Each slot: { slotIdx, role: 'GT1'|'GT2'|'GT3', roomId: string|null, roomIdx: number, pinnedTeacherId: string|null }
    const slots = [];
    rooms.forEach((rm, rIdx) => {
      const p = sessPins[rm.id] || {};
      const pGt1 = p.gt1 && activeTeachers.some((t) => t.id === p.gt1) ? p.gt1 : null;
      slots.push({
        slotIdx: slots.length,
        role: 'GT1',
        roomId: rm.id,
        roomIdx: rIdx,
        pinnedTeacherId: pGt1,
      });
      if (gt2RoomIds.has(rm.id)) {
        const pGt2 = p.gt2 && activeTeachers.some((t) => t.id === p.gt2) ? p.gt2 : null;
        slots.push({
          slotIdx: slots.length,
          role: 'GT2',
          roomId: rm.id,
          roomIdx: rIdx,
          pinnedTeacherId: pGt2,
        });
      }
    });
    for (let k = 0; k < numGt3; k++) {
      slots.push({
        slotIdx: slots.length,
        role: 'GT3',
        roomId: null,
        roomIdx: -1,
        pinnedTeacherId: null,
      });
    }

    // Also link each room to its GT1 slotIdx and GT2 slotIdx
    const roomSlots = new Map();
    slots.forEach((sl) => {
      if (!sl.roomId) return;
      if (!roomSlots.has(sl.roomId)) roomSlots.set(sl.roomId, {});
      if (sl.role === 'GT1') roomSlots.get(sl.roomId).gt1Slot = sl.slotIdx;
      else if (sl.role === 'GT2') roomSlots.get(sl.roomId).gt2Slot = sl.slotIdx;
    });

    return {
      sess,
      sIdx,
      rooms,
      roomIndexMap,
      activeTeachers,
      examSubjKeys: new Set(parseExamSubjects(sess.subject)),
      slots,
      roomSlots,
    };
  });

  // Precompute target GT2 count per teacher across all sessions where they are 'x'
  const teacherActiveTotal = new Map();
  const teacherTargetGt2 = new Map();
  let totalGt2SlotsAll = 0;
  let totalTeacherSessions = 0;

  sessionInfos.forEach((info) => {
    totalTeacherSessions += info.activeTeachers.length;
    totalGt2SlotsAll += info.slots.filter((sl) => sl.role === 'GT2').length;
    info.activeTeachers.forEach((t) => {
      teacherActiveTotal.set(t.id, (teacherActiveTotal.get(t.id) || 0) + 1);
    });
  });

  const avgGt2Ratio = totalTeacherSessions > 0 ? totalGt2SlotsAll / totalTeacherSessions : 0;
  for (const t of teachers) {
    const act = teacherActiveTotal.get(t.id) || 0;
    teacherTargetGt2.set(t.id, act * avgGt2Ratio);
  }

  // Evaluate total objective cost for a candidate solution
  // sol: array per session of Array<teacherId | null> indexed by slotIdx
  function computeTotalCost(sol) {
    let cost = 0;
    const roomVisits = new Map(); // `${tId}|${roomId}` -> count
    const pairs = new Map(); // pairKey -> count
    const gt2Counts = new Map();
    const gt3Counts = new Map();

    for (let sIdx = 0; sIdx < sessionInfos.length; sIdx++) {
      const info = sessionInfos[sIdx];
      const assign = sol[sIdx];

      for (let i = 0; i < info.slots.length; i++) {
        const tId = assign[i];
        if (!tId) continue;
        const t = teacherMap.get(tId);
        const sl = info.slots[i];

        if (sl.role === 'GT2') {
          gt2Counts.set(tId, (gt2Counts.get(tId) || 0) + 1);
        } else if (sl.role === 'GT3') {
          gt3Counts.set(tId, (gt3Counts.get(tId) || 0) + 1);
        }

        if (sl.roomId) {
          // Rule 6: Weak health
          if (
            rules.respectWeakHealth &&
            t.healthLimited &&
            Array.isArray(t.allowedRooms) &&
            t.allowedRooms.length > 0 &&
            !t.allowedRooms.includes(sl.roomId)
          ) {
            cost += 120000;
          }

          // Rule 1: Room repeat
          if (rules.noRoomRepeat) {
            const rv = `${tId}|${sl.roomId}`;
            const prev = roomVisits.get(rv) || 0;
            if (prev > 0) cost += 12000 * prev;
            roomVisits.set(rv, prev + 1);
          }

          // Rule 3: Own subject
          if (rules.avoidOwnSubject) {
            const tSubj = normalizeSubject(t.subject);
            if (tSubj && info.examSubjKeys.has(tSubj)) {
              cost += sl.role === 'GT1' ? 3200 : 1100;
            }
          }
        }
      }

      // Room pair checks (Rule 2 + Rule 4)
      for (const [, rs] of info.roomSlots.entries()) {
        if (rs.gt1Slot === undefined || rs.gt2Slot === undefined) continue;
        const id1 = assign[rs.gt1Slot];
        const id2 = assign[rs.gt2Slot];
        if (!id1 || !id2) continue;

        if (rules.noPairRepeat) {
          const pk = pairKey(id1, id2);
          const prevP = pairs.get(pk) || 0;
          if (prevP > 0) cost += 9000 * prevP;
          pairs.set(pk, prevP + 1);
        }

        if (rules.avoidSameSubjectPair) {
          const t1 = teacherMap.get(id1);
          const t2 = teacherMap.get(id2);
          const k1 = getSubjectPairKey(t1.subject);
          const k2 = getSubjectPairKey(t2.subject);
          if (k1.key && k1.key === k2.key) {
            cost += k1.isGenericRole ? 600 : 2500;
          }
        }
      }
    }

    // Rule 5: Role balancing across sessions
    if (rules.balanceRoles) {
      for (const [tId, act] of teacherActiveTotal.entries()) {
        if (act === 0) continue;
        const c2 = gt2Counts.get(tId) || 0;
        const target2 = teacherTargetGt2.get(tId) || 0;
        const diff2 = c2 - target2;
        cost += 2200 * diff2 * diff2;

        const c3 = gt3Counts.get(tId) || 0;
        if (c3 > 1) cost += 1800 * (c3 - 1) * (c3 - 1);
      }
    }

    return cost;
  }

  // Helper for incremental single-slot cost during greedy construction
  let bestSol = null;
  let bestCost = Infinity;

  for (let attempt = 0; attempt < restarts; attempt++) {
    const rng = createRng(baseSeed + attempt * 7919);
    const sol = sessionInfos.map((info) => new Array(info.slots.length).fill(null));

    // Tracking state across sessions for constructive pass
    const roomVisits = new Map();
    const pairs = new Map();
    const gt2Counts = new Map();
    const gt3Counts = new Map();

    // Place pinned slots first
    for (let sIdx = 0; sIdx < sessionInfos.length; sIdx++) {
      const info = sessionInfos[sIdx];
      info.slots.forEach((sl, slotIdx) => {
        if (sl.pinnedTeacherId) {
          sol[sIdx][slotIdx] = sl.pinnedTeacherId;
          if (sl.roomId) {
            const rv = `${sl.pinnedTeacherId}|${sl.roomId}`;
            roomVisits.set(rv, (roomVisits.get(rv) || 0) + 1);
          }
          if (sl.role === 'GT2') {
            gt2Counts.set(sl.pinnedTeacherId, (gt2Counts.get(sl.pinnedTeacherId) || 0) + 1);
          } else if (sl.role === 'GT3') {
            gt3Counts.set(sl.pinnedTeacherId, (gt3Counts.get(sl.pinnedTeacherId) || 0) + 1);
          }
        }
      });
      for (const [, rs] of info.roomSlots.entries()) {
        if (rs.gt1Slot === undefined || rs.gt2Slot === undefined) continue;
        const id1 = sol[sIdx][rs.gt1Slot];
        const id2 = sol[sIdx][rs.gt2Slot];
        if (id1 && id2) {
          const pk = pairKey(id1, id2);
          pairs.set(pk, (pairs.get(pk) || 0) + 1);
        }
      }
    }

    // Constructive placement per session
    for (let sIdx = 0; sIdx < sessionInfos.length; sIdx++) {
      const info = sessionInfos[sIdx];
      const placedSet = new Set(sol[sIdx].filter(Boolean));
      const unplaced = info.activeTeachers.filter((t) => !placedSet.has(t.id));

      // Place health-limited teachers first so they get their allowed rooms!
      const weakFirst = shuffled(
        unplaced.filter((t) => t.healthLimited && t.allowedRooms?.length > 0),
        rng
      );
      const others = shuffled(
        unplaced.filter((t) => !(t.healthLimited && t.allowedRooms?.length > 0)),
        rng
      );
      const orderedTeachers = [...weakFirst, ...others];

      // Shuffle open slot order slightly for diversity, while prioritizing GT1 before GT2 for weak-health?
      // Actually evaluating all open slots per teacher picks the minimum-cost slot directly!
      for (const t of orderedTeachers) {
        let bestSlotIdx = -1;
        let minSlotCost = Infinity;

        const openSlotIndices = [];
        for (let i = 0; i < info.slots.length; i++) {
          if (sol[sIdx][i] === null) openSlotIndices.push(i);
        }
        if (openSlotIndices.length === 0) break;

        for (const slotIdx of shuffled(openSlotIndices, rng)) {
          const sl = info.slots[slotIdx];
          let sc = 0;

          if (sl.roomId) {
            if (
              rules.respectWeakHealth &&
              t.healthLimited &&
              Array.isArray(t.allowedRooms) &&
              t.allowedRooms.length > 0 &&
              !t.allowedRooms.includes(sl.roomId)
            ) {
              sc += 120000;
            }
            if (rules.noRoomRepeat) {
              const prev = roomVisits.get(`${t.id}|${sl.roomId}`) || 0;
              if (prev > 0) sc += 12000 * prev;
            }
            if (rules.avoidOwnSubject) {
              const tSubj = normalizeSubject(t.subject);
              if (tSubj && info.examSubjKeys.has(tSubj)) {
                sc += sl.role === 'GT1' ? 3200 : 1100;
              }
            }
            // Check partner if already assigned in this room
            const rs = info.roomSlots.get(sl.roomId);
            const partnerSlot = sl.role === 'GT1' ? rs?.gt2Slot : rs?.gt1Slot;
            if (partnerSlot !== undefined && sol[sIdx][partnerSlot]) {
              const partnerId = sol[sIdx][partnerSlot];
              if (rules.noPairRepeat) {
                const prevP = pairs.get(pairKey(t.id, partnerId)) || 0;
                if (prevP > 0) sc += 9000 * prevP;
              }
              if (rules.avoidSameSubjectPair) {
                const partner = teacherMap.get(partnerId);
                const k1 = getSubjectPairKey(t.subject);
                const k2 = getSubjectPairKey(partner.subject);
                if (k1.key && k1.key === k2.key) {
                  sc += k1.isGenericRole ? 600 : 2500;
                }
              }
            }
          }

          if (rules.balanceRoles) {
            const cur2 = gt2Counts.get(t.id) || 0;
            const tgt2 = teacherTargetGt2.get(t.id) || 0;
            if (sl.role === 'GT2') {
              const before = (cur2 - tgt2) ** 2;
              const after = (cur2 + 1 - tgt2) ** 2;
              sc += 2200 * (after - before);
            } else if (sl.role === 'GT1') {
              // Slight reward for GT1 if currently over-indexed on GT2
              if (cur2 > tgt2) sc -= 200;
            } else if (sl.role === 'GT3') {
              const cur3 = gt3Counts.get(t.id) || 0;
              sc += 1800 * ((cur3 + 1) ** 2 - cur3 ** 2);
            }
          }

          // Tiny jitter tie-breaker
          sc += rng() * 0.5;

          if (sc < minSlotCost) {
            minSlotCost = sc;
            bestSlotIdx = slotIdx;
          }
        }

        if (bestSlotIdx >= 0) {
          sol[sIdx][bestSlotIdx] = t.id;
          const sl = info.slots[bestSlotIdx];
          if (sl.roomId) {
            const rv = `${t.id}|${sl.roomId}`;
            roomVisits.set(rv, (roomVisits.get(rv) || 0) + 1);
            const rs = info.roomSlots.get(sl.roomId);
            const partnerSlot = sl.role === 'GT1' ? rs?.gt2Slot : rs?.gt1Slot;
            if (partnerSlot !== undefined && sol[sIdx][partnerSlot]) {
              const pk = pairKey(t.id, sol[sIdx][partnerSlot]);
              pairs.set(pk, (pairs.get(pk) || 0) + 1);
            }
          }
          if (sl.role === 'GT2') {
            gt2Counts.set(t.id, (gt2Counts.get(t.id) || 0) + 1);
          } else if (sl.role === 'GT3') {
            gt3Counts.set(t.id, (gt3Counts.get(t.id) || 0) + 1);
          }
        }
      }
    }

    // Phase 2: Fast local search (2-opt pairwise swaps within each session)
    let currentCost = computeTotalCost(sol);
    let improved = true;
    let passes = 0;
    while (improved && passes < 30 && currentCost > 0) {
      improved = false;
      passes++;
      for (let sIdx = 0; sIdx < sessionInfos.length; sIdx++) {
        const info = sessionInfos[sIdx];
        const unpinnedIndices = [];
        for (let i = 0; i < info.slots.length; i++) {
          if (!info.slots[i].pinnedTeacherId && sol[sIdx][i] !== null) {
            unpinnedIndices.push(i);
          }
        }
        // Check swaps
        for (let a = 0; a < unpinnedIndices.length; a++) {
          const idxA = unpinnedIndices[a];
          for (let b = a + 1; b < unpinnedIndices.length; b++) {
            const idxB = unpinnedIndices[b];
            // Swap
            const tmp = sol[sIdx][idxA];
            sol[sIdx][idxA] = sol[sIdx][idxB];
            sol[sIdx][idxB] = tmp;

            const newCost = computeTotalCost(sol);
            if (newCost < currentCost - 1e-6) {
              currentCost = newCost;
              improved = true;
            } else {
              // Revert
              sol[sIdx][idxB] = sol[sIdx][idxA];
              sol[sIdx][idxA] = tmp;
            }
          }
        }
      }
    }

    if (currentCost < bestCost) {
      bestCost = currentCost;
      bestSol = sol.map((arr) => [...arr]);
    }
    if (bestCost === 0) break;
  }

  // Convert bestSol into structured schedule object
  const sessionsResult = {};
  sessionInfos.forEach((info, sIdx) => {
    const roomsObj = {};
    const gt3Arr = [];
    info.rooms.forEach((rm) => {
      roomsObj[rm.id] = { gt1: null, gt2: null };
    });

    const assign = bestSol ? bestSol[sIdx] : [];
    info.slots.forEach((sl, slotIdx) => {
      const tId = assign[slotIdx] || null;
      if (!tId) return;
      if (sl.role === 'GT1' && sl.roomId) {
        roomsObj[sl.roomId].gt1 = tId;
      } else if (sl.role === 'GT2' && sl.roomId) {
        roomsObj[sl.roomId].gt2 = tId;
      } else if (sl.role === 'GT3') {
        gt3Arr.push(tId);
      }
    });

    sessionsResult[info.sess.id] = {
      rooms: roomsObj,
      gt3: gt3Arr,
    };
  });

  const schedule = {
    generatedAt: new Date().toISOString(),
    seed: baseSeed,
    cost: bestCost,
    rules,
    sessions: sessionsResult,
  };

  return {
    schedule,
    audit: auditSchedule(council, schedule, rules),
  };
}
