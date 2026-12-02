import type { PlatformConfig } from 'homebridge';

/**
 * Per-doorbell config. Mirrors `cameras.items` in config.schema.json.
 */
export interface DoorbellConfig {
  name: string;
  id?: string;
  manufacturer?: string;
  model?: string;
  serialNumber?: string;
}

/**
 * Platform config. Mirrors config.schema.json.
 */
export interface SipDoorbellPlatformConfig extends PlatformConfig {
  cameras?: DoorbellConfig[];
  videoProcessor?: string;
  debug?: boolean;
}
