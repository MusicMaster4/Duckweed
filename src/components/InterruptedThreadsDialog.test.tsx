import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InterruptedThreadsDialog, type InterruptedThread } from "./InterruptedThreadsDialog";

const thread = (term: string): InterruptedThread =>
  ({ term, title: "Title " + term, project: "app", agent: "claude", at: Date.now() - 5 * 60_000 });

const render = (threads: InterruptedThread[]) => renderToStaticMarkup(
  <InterruptedThreadsDialog threads={threads} onContinue={() => {}} onClose={() => {}} onNeverAsk={() => {}} />);

test("one thread needs no picking, several can be chosen", () => {
  const one = render([thread("a")]);
  expect(one).toContain("this thread was");
  expect(one).toContain("Continue thread");
  expect(one.match(/type="checkbox"/g)).toHaveLength(1);

  const many = render([thread("a"), thread("b"), thread("c")]);
  expect(many).toContain("these 3 threads were");
  expect(many).toContain("Continue 3 threads");
  expect(many.match(/type="checkbox"/g)).toHaveLength(4);
});
