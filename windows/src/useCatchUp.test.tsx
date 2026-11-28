import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { installDom, removeDom, render, settle } from "./testing";
import { useCatchUp } from "./useCatchUp";

beforeAll(installDom);
afterAll(removeDom);

function Probe({ active, data, check, interval }: { active: boolean; data: unknown; check: () => Promise<unknown>; interval: number }) {
  useCatchUp(active, data, check, interval);
  return null;
}

test("a catch-up is asked for after each read of today, not only when the page opened", async () => {
  let asked = 0;
  const check = async () => { asked += 1; };
  const view = await render(<Probe active data={undefined} check={check} interval={40} />);
  expect(asked).toBe(0);
  const read = async (data: object) => { await act(async () => view.rerender(<Probe active data={data} check={check} interval={40} />)); };
  await read({});
  expect(asked).toBe(1);
  await read({});
  expect(asked).toBe(1);
  await settle(60);
  await read({});
  expect(asked).toBe(2);
  await act(async () => view.rerender(<Probe active={false} data={{}} check={check} interval={40} />));
  await settle(60);
  await act(async () => view.rerender(<Probe active={false} data={{}} check={check} interval={40} />));
  expect(asked).toBe(2);
  await view.unmount();
});

test("a failed question is asked again at the next read", async () => {
  let asked = 0;
  const check = async () => { asked += 1; throw new Error("offline"); };
  const view = await render(<Probe active data={{}} check={check} interval={60_000} />);
  await settle();
  const read = async () => { await act(async () => view.rerender(<Probe active data={{}} check={check} interval={60_000} />)); await settle(); };
  await read();
  await read();
  expect(asked).toBe(3);
  await view.unmount();
});
