# todo-buggy

Genesis 体验案例使用的示例项目：一个**故意埋了 3 个 bug** 的零依赖 Todo 应用（需要 Node 18+）。

```bash
npm test      # 7 个测试，6 个失败；3 个 bug 全修好后 7/7 通过
npm run dev   # http://localhost:5173
```

| Bug | 位置 | 表现 |
| :-- | :-- | :-- |
| #1 | `toggleTodo` | 按数组下标而不是 id 匹配，删除过元素后会勾错项 |
| #2 | `filterTodos` | 「未完成」和「已完成」两个筛选写反了 |
| #3 | `remainingCount` | 底部「N 项未完成」统计的其实是已完成数量 |

用法见主仓库 [README 的体验案例](../../README.md#体验案例)。想重新体验的话，`git checkout examples/todo-buggy` 就能把 bug 恢复回来。
