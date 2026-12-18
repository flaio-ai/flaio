export const MAX_MACHINE_LABEL_LENGTH = 64;

export function cappedMachineLabel(label: string | undefined): string | undefined {
  const trimmed = label?.trim().slice(0, MAX_MACHINE_LABEL_LENGTH).trim();
  return trimmed ? trimmed : undefined;
}

export function machineLabel(
  relayConfig: { machineName?: string },
  env: Record<string, string | undefined>,
): string | undefined {
  return cappedMachineLabel(env.FLAIO_MACHINE_NAME) ?? cappedMachineLabel(relayConfig.machineName);
}
