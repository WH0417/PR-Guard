#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

const KINDS = new Set(['solve', 'review', 'adjust']);
const STATES = new Set(['pending', 'running', 'done', 'blocked']);

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function readGraph(snapshot) {
  if (!snapshot || !Number.isSafeInteger(snapshot.slots) || snapshot.slots < 0
      || !Array.isArray(snapshot.tasks)) {
    throw new Error('snapshot requires non-negative integer slots and a tasks array');
  }

  const tasks = new Map();
  for (const [index, task] of snapshot.tasks.entries()) {
    if (!task || !isId(task.id)) throw new Error(`tasks[${index}].id must be a non-empty trimmed string`);
    const { id, kind, state, deps, actor, estimate_s: estimate = 1 } = task;
    if (tasks.has(id)) throw new Error(`duplicate task id: ${id}`);
    if (!KINDS.has(kind)) throw new Error(`${id}: kind must be solve or review`);
    if (!STATES.has(state)) throw new Error(`${id}: invalid state`);
    if (!Array.isArray(deps) || !deps.every(isId) || new Set(deps).size !== deps.length) {
      throw new Error(`${id}: deps must be an array of distinct task ids`);
    }
    if (!Number.isFinite(estimate) || estimate < 0) {
      throw new Error(`${id}: estimate_s must be a finite non-negative number`);
    }
    if (actor !== undefined && !isId(actor)) {
      throw new Error(`${id}: actor must be a non-empty trimmed string`);
    }
    tasks.set(id, { id, kind, state, deps, actor, estimate, dependents: [] });
  }

  const indegrees = new Map();
  const order = [];
  for (const task of tasks.values()) {
    indegrees.set(task.id, task.deps.length);
    if (!task.deps.length) order.push(task);
    for (const dep of task.deps) {
      if (dep === task.id) throw new Error(`${task.id}: self-dependency`);
      const prerequisite = tasks.get(dep);
      if (!prerequisite) throw new Error(`${task.id}: missing dependency ${dep}`);
      if (task.kind === 'review' && prerequisite.kind === 'solve'
          && task.actor !== undefined && task.actor === prerequisite.actor) {
        throw new Error(`${task.id}: reviewer and producer ${dep} must have different actors`);
      }
      prerequisite.dependents.push(task);
    }
    if (task.kind === 'adjust' && !task.deps.some(dep => tasks.get(dep).kind === 'review')) {
      throw new Error(`${task.id}: adjust requires a review dependency`);
    }
  }

  for (let next = 0; next < order.length; next += 1) {
    for (const child of order[next].dependents) {
      const degree = indegrees.get(child.id) - 1;
      indegrees.set(child.id, degree);
      if (degree === 0) order.push(child);
    }
  }
  if (order.length !== tasks.size) {
    throw new Error('dependency cycle in task graph');
  }
  return { tasks, order };
}

function rankReady(order, tasks) {
  // A completed dependency is fulfilled even if its old prerequisites are blocked.
  for (const task of order) {
    task.blockers = new Set();
    if (task.state === 'done') continue;
    if (task.state === 'blocked') task.blockers.add(task.id);
    for (const dep of task.deps) {
      for (const blocker of tasks.get(dep).blockers) task.blockers.add(blocker);
    }
  }

  for (let i = order.length - 1; i >= 0; i -= 1) {
    const task = order[i];
    task.pathSeconds = 0;
    if (task.state === 'done' || task.blockers.size) continue;
    const tail = task.dependents.reduce((longest, child) => Math.max(longest, child.pathSeconds), 0);
    task.pathSeconds = task.estimate + tail;
    if (!Number.isFinite(task.pathSeconds)) throw new Error(`${task.id}: longest path estimate overflow`);
  }

  const ready = [];
  const dependencyBlocked = [];
  for (const task of tasks.values()) {
    if (task.state !== 'pending') continue;
    const waitingOn = task.deps.filter(id => tasks.get(id).state !== 'done');
    if (waitingOn.length) {
      dependencyBlocked.push({ id: task.id, waiting_on: waitingOn, blocked_by: [...task.blockers] });
    } else {
      ready.push(task);
    }
  }
  ready.sort((a, b) => b.pathSeconds - a.pathSeconds || Number(a.id > b.id) - Number(a.id < b.id));
  return { ready, dependencyBlocked };
}

function planWave(snapshot) {
  const { tasks, order } = readGraph(snapshot);
  const { ready, dependencyBlocked } = rankReady(order, tasks);
  const { slots } = snapshot;
  const running = order.filter(task => task.state === 'running');
  const busyActors = new Set();
  for (const { actor } of running) {
    if (actor === undefined) continue;
    if (busyActors.has(actor)) throw new Error(`actor ${actor} has multiple running tasks`);
    busyActors.add(actor);
  }

  const reviews = ready.filter(task => task.kind === 'review');
  const otherTasks = ready.filter(task => task.kind !== 'review');
  const selected = [];
  for (const task of [...reviews, ...otherTasks]) {
    if (selected.length >= slots) break;
    if (busyActors.has(task.actor)) continue;
    selected.push(task);
    if (task.actor !== undefined) busyActors.add(task.actor);
  }
  const dispatch = new Set(selected.map(task => task.id));
  const queued = ready.filter(task => !dispatch.has(task.id));
  const actorBlocked = queued.filter(task => busyActors.has(task.actor));
  const reviewCount = selected.filter(task => task.kind === 'review').length;
  const solveSelected = selected.some(task => task.kind === 'solve');
  let reason = 'ready_tasks';
  if (reviewCount > 1) {
    reason = 'parallel_reviews';
  } else if (reviewCount && solveSelected) {
    reason = 'solve_and_review_in_same_wave';
  } else if (reviewCount && slots === 1 && otherTasks.some(task => task.kind === 'solve')) {
    reason = 'review_ready_single_slot';
  }

  const blocked = order.filter(task => task.state === 'blocked').map(task => task.id);
  let status = 'dispatch';
  if (!dispatch.size) {
    if (ready.length || running.length) {
      status = 'waiting';
      if (!ready.length) {
        reason = 'running_tasks_may_finish';
      } else {
        reason = slots === 0 ? 'ready_but_no_slots' : 'ready_but_actors_busy';
      }
    } else if (order.every(task => task.state === 'done')) {
      status = 'complete';
      reason = 'all_tasks_done';
    } else {
      status = 'stalled';
      reason = 'blocked_tasks_remain';
    }
  }
  return {
    status,
    reason,
    dispatch: [...dispatch],
    queued: queued.map(task => task.id),
    actor_blocked: actorBlocked.map(task => ({ id: task.id, actor: task.actor })),
    dependency_blocked: dependencyBlocked,
    running: running.map(task => task.id),
    blocked,
  };
}

function main(args) {
  if (args.length !== 1) {
    console.error('Usage: node plan-wave.cjs <snapshot.json>');
    return 2;
  }
  try {
    const input = fs.readFileSync(args[0], 'utf8').replace(/^\uFEFF/, '');
    console.log(JSON.stringify(planWave(JSON.parse(input)), null, 2));
    return 0;
  } catch (error) {
    console.error(`${args[0]}: ${error.message}`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
