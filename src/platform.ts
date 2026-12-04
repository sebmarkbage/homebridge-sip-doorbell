import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import type { DoorbellConfig, SipDoorbellPlatformConfig } from './config.js';
import { DoorbellCameraAccessory } from './doorbellAccessory.js';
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

      let accessory = this.cachedAccessories.get(uuid);
      if (accessory) {
        this.log.info('Restoring existing doorbell from cache:', accessory.displayName);
        accessory.context.config = doorbellConfig;
        this.api.updatePlatformAccessories([accessory]);
      } else {
        this.log.info('Adding new doorbell:', doorbellConfig.name);
        accessory = new this.api.platformAccessory(doorbellConfig.name, uuid, this.api.hap.Categories.VIDEO_DOORBELL);
        accessory.context.config = doorbellConfig satisfies DoorbellConfig;
      }

      const doorbell = new DoorbellCameraAccessory(this, accessory, doorbellConfig);
      this.doorbells.set(uuid, doorbell);

      if (!this.cachedAccessories.has(uuid)) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }

    // remove cached doorbells that are no longer in the config
    const stale = [...this.cachedAccessories.values()].filter(accessory => !seen.has(accessory.UUID));
    if (stale.length > 0) {
      for (const accessory of stale) {
        this.log.info('Removing doorbell no longer in config:', accessory.displayName);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }
}
