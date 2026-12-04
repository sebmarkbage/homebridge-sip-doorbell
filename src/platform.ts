import type { API, Categories, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import type { DoorbellConfig, SipDoorbellPlatformConfig } from './config.js';
import { DoorbellCameraAccessory } from './doorbellAccessory.js';
import { DoorLockAccessory, lockName } from './lockAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/**
 * Dynamic platform that publishes one Doorbell Camera accessory per entry in `cameras`.
 */
export class SipDoorbellPlatform implements DynamicPlatformPlugin {
  public readonly config: SipDoorbellPlatformConfig;

  // accessories restored from the Homebridge cache, keyed by UUID
  private readonly cachedAccessories: Map<string, PlatformAccessory> = new Map();

  // active doorbells, keyed by UUID
  public readonly doorbells: Map<string, DoorbellCameraAccessory> = new Map();

  // active locks, keyed by UUID
  public readonly locks: Map<string, DoorLockAccessory> = new Map();

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.config = config as SipDoorbellPlatformConfig;

    this.log.debug('Finished initializing platform:', this.config.name);

    // Homebridge has restored all cached accessories by the time this fires,
    // so only now is it safe to register new ones.
    this.api.on('didFinishLaunching', () => {
      this.setupDoorbells();
    });

    // Homebridge exits once nothing is left running (or after 5s), so this
    // has time to unregister from SIP and hang up any call.
    this.api.on('shutdown', () => {
      for (const lock of this.locks.values()) {
        lock.shutdown();
      }
      for (const doorbell of this.doorbells.values()) {
        void doorbell.shutdown().catch((err: unknown) => {
          this.log.error('Failed to shut down doorbell:', err);
        });
      }
    });
  }

  /**
   * Invoked when Homebridge restores cached accessories from disk at startup.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  private setupDoorbells() {
    const configs = this.config.cameras ?? [];
    const seen = new Set<string>();

    for (const doorbellConfig of configs) {
      if (!doorbellConfig?.name) {
        this.log.warn('Skipping doorbell without a name in config.');
        continue;
      }

      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${doorbellConfig.id ?? doorbellConfig.name}`);
      if (seen.has(uuid)) {
        this.log.error('Skipping duplicate doorbell "%s". Give each doorbell a unique name or id.', doorbellConfig.name);
        continue;
      }
      seen.add(uuid);

      const accessory = this.restoreOrCreate(uuid, doorbellConfig.name, this.api.hap.Categories.VIDEO_DOORBELL, doorbellConfig);
      const doorbell = new DoorbellCameraAccessory(this, accessory, doorbellConfig);
      this.doorbells.set(uuid, doorbell);
      this.registerIfNew(accessory);

      if (doorbellConfig.unlockDTMF?.trim()) {
        // A separate accessory, so it can be placed and named on its own.
        const lockUuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${doorbellConfig.id ?? doorbellConfig.name}:lock`);
        seen.add(lockUuid);
        const lockAccessory = this.restoreOrCreate(lockUuid, lockName(doorbellConfig), this.api.hap.Categories.DOOR_LOCK, doorbellConfig);
        this.locks.set(lockUuid, new DoorLockAccessory(this, lockAccessory, doorbellConfig, doorbell.sip));
        this.registerIfNew(lockAccessory);
      }
    }

    // remove cached doorbells and locks that are no longer in the config
    const stale = [...this.cachedAccessories.values()].filter(accessory => !seen.has(accessory.UUID));
    if (stale.length > 0) {
      for (const accessory of stale) {
        this.log.info('Removing accessory no longer in config:', accessory.displayName);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  private restoreOrCreate(uuid: string, name: string, category: Categories, config: DoorbellConfig): PlatformAccessory {
    let accessory = this.cachedAccessories.get(uuid);
    if (accessory) {
      this.log.info('Restoring existing accessory from cache:', accessory.displayName);
      if (accessory.displayName !== name) {
        accessory.updateDisplayName(name);
      }
      accessory.context.config = config;
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.log.info('Adding new accessory:', name);
      accessory = new this.api.platformAccessory(name, uuid, category);
      accessory.context.config = config;
    }
    return accessory;
  }

  private registerIfNew(accessory: PlatformAccessory) {
    if (!this.cachedAccessories.has(accessory.UUID)) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
  }
}
