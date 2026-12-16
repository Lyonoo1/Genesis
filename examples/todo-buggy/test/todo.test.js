import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addTodo,
  toggleTodo,
  removeTodo,
  filterTodos,
  remainingCount,
  clearCompleted,
} from '../src/todo.js';

function seed() {
  let list = [];
  list = addTodo(list, 'Buy milk');
  list = addTodo(list, 'Write README');
  list = addTodo(list, 'Ship v1');
  return list;
}

test('addTodo rejects empty title', () => {
  assert.throws(() => addTodo([], '   '), /title is required/);
});

test('toggleTodo flips the item with the given id', () => {
  const list = seed();
  const target = list[1];
  const next = toggleTodo(list, target.id);
  assert.equal(next.find((t) => t.id === target.id).done, true);
  assert.equal(next.filter((t) => t.done).length, 1);
});

test('toggleTodo still works after an item was removed', () => {
  let list = seed();
  list = removeTodo(list, list[0].id);
  const target = list[0];
  list = toggleTodo(list, target.id);
  assert.equal(list.find((t) => t.id === target.id).done, true);
});

test('filterTodos("active") returns unfinished items', () => {
  let list = seed();
  list = toggleTodo(list, list[0].id);
  const active = filterTodos(list, 'active');
  assert.equal(active.length, 2);
  assert.ok(active.every((t) => !t.done));
});

test('filterTodos("completed") returns finished items', () => {
  let list = seed();
  list = toggleTodo(list, list[2].id);
  const completed = filterTodos(list, 'completed');
  assert.deepEqual(
    completed.map((t) => t.title),
    ['Ship v1'],
  );
});

test('remainingCount counts unfinished items', () => {
  let list = seed();
  list = toggleTodo(list, list[0].id);
  assert.equal(remainingCount(list), 2);
});

test('clearCompleted removes finished items', () => {
  let list = seed();
  list = toggleTodo(list, list[1].id);
  assert.equal(clearCompleted(list).length, 2);
});
