import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));
vi.mock('./childEnv.js', () => ({ terminalEnv: () => ({}) }));

const LOGGED_OUT = { subscription_type: null, rate_limits_available: false, rate_limits: null };
const NO_LIMITS = { subscription_type: 'max', rate_limits_available: true, rate_limits: null };
const OK = {
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: { five_hour: null, seven_day: { utilization: 3, resets_at: '2027-01-01T21:00:00+00:00' }, model_scoped: [] },
};

/** 決まった応答を順に返し、尽きたら最後の応答を返し続ける CLI 1 プロセス。 */
function cli(...answers: unknown[]) {
  let i = 0;
  return {
    close: vi.fn(),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
      answers[Math.min(i++, answers.length - 1)],
  };
}

let getUsage: typeof import('./usage.js').getUsage;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  query.mockReset();
  ({ getUsage } = await import('./usage.js'));
});
afterEach(() => vi.useRealTimers());

it.each([
  ['ログインを見失った', LOGGED_OUT],
  ['枠を取得できなかった', NO_LIMITS],
])('常駐の CLI が%sら、プロセスを終了して作り直し、使用量が戻る', async (_name, lost) => {
  const stale = cli(OK, lost);
  query.mockReturnValueOnce(stale).mockReturnValueOnce(cli(OK));

  expect((await getUsage()).available).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect((await getUsage()).available).toBe(false);
  expect(stale.close).toHaveBeenCalledOnce();

  // バックオフ中は起動し直さない
  vi.advanceTimersByTime(29_000);
  expect((await getUsage()).available).toBe(false);
  expect(query).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(60_000);
  const back = await getUsage();
  expect(back.available).toBe(true);
  expect(back.sevenDay?.utilization).toBe(3);
  expect(query).toHaveBeenCalledTimes(2);
});

it('取得できている間は同じプロセスを使い続ける', async () => {
  const live = cli(OK);
  query.mockReturnValue(live);
  await getUsage();
  vi.advanceTimersByTime(60_000);
  await getUsage();
  expect(query).toHaveBeenCalledTimes(1);
  expect(live.close).not.toHaveBeenCalled();
});
