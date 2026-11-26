import { doctorEndpoint, toJUnitXml, type CheckId, type CheckName, type Profile } from 'inferdiff-js';

const profile: Profile = 'relay';
const checks = ['C2', 'C8'] as const satisfies readonly CheckId[];

export const names = {
  C2: 'REASONING_STARVATION',
  C8: 'MODEL_SWAP_DRIFT',
} satisfies Record<(typeof checks)[number], CheckName>;

export async function relayReport(baseUrl: string): Promise<string> {
  return toJUnitXml(await doctorEndpoint({ baseUrl, profile, checks }));
}
