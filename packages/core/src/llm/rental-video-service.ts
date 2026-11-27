export interface RentalVideoPaths {
  readonly workerDir?: string;
  readonly comfyDir?: string;
  readonly python?: string;
}

export const primaryRentalVideoService = "local-h3";

export function isRentalVideoService(service?: string): boolean {
  return service === primaryRentalVideoService || Boolean(service?.startsWith(primaryRentalVideoService + ":"));
}