// Todo 核心逻辑（纯函数，不依赖 DOM）
// ⚠️ 本文件故意埋了 3 个 bug，供 Genesis 体验案例使用，请不要直接"修好"后提交。

let nextId = 1;

export function createTodo(title) {
  const trimmed = String(title ?? '').trim();
  if (!trimmed) {
    throw new Error('title is required');
  }
  return { id: nextId++, title: trimmed, done: false };
}

export function addTodo(list, title) {
  return [...list, createTodo(title)];
}

// BUG #1：按数组下标而不是 id 匹配，删除过元素后会切换错的那一项
export function toggleTodo(list, id) {
  return list.map((todo, index) => (index === id ? { ...todo, done: !todo.done } : todo));
}

export function removeTodo(list, id) {
  return list.filter((todo) => todo.id !== id);
}

// BUG #2：active / completed 两个分支写反了
export function filterTodos(list, filter) {
  switch (filter) {
    case 'active':
      return list.filter((todo) => todo.done);
    case 'completed':
      return list.filter((todo) => !todo.done);
    default:
      return list;
  }
}

// BUG #3：统计的是"已完成"而不是"剩余未完成"
export function remainingCount(list) {
  return list.filter((todo) => todo.done).length;
}

export function clearCompleted(list) {
  return list.filter((todo) => !todo.done);
}
