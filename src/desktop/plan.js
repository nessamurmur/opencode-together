import { loading, statusLabel, watchPlan } from "../plan-todos.ts"
import { el } from "./dom.js"

export function planPage(session, onCleanup) {
  const page = el("div", "page log")
  page.style.overflowWrap = "anywhere"
  let stop
  onCleanup(() => stop?.())
  return {
    page,
    show(visible) {
      if (!visible || page.hidden) {
        stop?.()
        stop = undefined
      } else if (!stop) {
        page.replaceChildren(loading.notice)
        stop = watchPlan(session.server, session.id, (plan) => {
          if (plan.notice) return page.replaceChildren(plan.notice)
          page.replaceChildren(
            ...plan.todos.map((todo) => {
              const row = el("p", "", el("b", "", statusLabel(todo)), " · ", todo.content)
              row.style.marginBottom = "12px"
              return row
            }),
          )
        })
      }
    },
  }
}
