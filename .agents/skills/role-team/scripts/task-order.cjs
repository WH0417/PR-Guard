'use strict';

// Both scheduling modes share graph validation. The estimator also ranks ready tasks.
module.exports = function taskOrder(tasks, compare, successors = 'successors') {
  const order = [], ready = [], remaining = new Map();
  for (const task of tasks.values()) {
    remaining.set(task.id, task.deps.length);
    if (!task.deps.length) ready.push(task);
  }
  while (ready.length) {
    if (compare) ready.sort(compare);
    const task = ready.shift();
    order.push(task);
    for (const child of task[successors]) {
      const left = remaining.get(child.id) - 1;
      remaining.set(child.id, left);
      if (!left) ready.push(child);
    }
  }
  if (order.length !== tasks.size) throw new Error('dependency cycle in task graph');
  return order;
};
