import { act as preactAct } from 'preact/test-utils';

export async function act(callback: () => unknown): Promise<void> {
  await preactAct(async () => {
    await callback();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) {
    await preactAct(async () => {
      for (let j = 0; j < 4; j++) await Promise.resolve();
    });
  }
}
