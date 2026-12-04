import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { DoorbellConfig } from './config.js';
import type { SipDoorbellPlatform } from './platform.js';
import { PLUGIN_NAME } from './settings.js';
import type { SipClient } from './sipClient.js';

/** How long the lock shows as unlocked after the unlock DTMF is sent. */
const RELOCK_MS = 5_000;

/**
 * The lock's name: `lockName` if set, otherwise the doorbell's name without a
 * trailing "Doorbell" or "Camera", plus " Lock".
 */
export function lockName(config: DoorbellConfig): string {
  const name = config.lockName?.trim();
  if (name) {
    return name;
  }
  const base = config.name.trim().replace(/\s*(?:doorbell|camera)$/i, '');
  return base ? `${base} Lock` : 'Lock';
}

/**
 * A Lock accessory that unlocks the door by sending `unlockDTMF` on the
 * doorbell's current call. It's always locked, except for a few seconds after
 * an unlock. Unlocking fails without an answered call.
 */
export class DoorLockAccessory {
  private readonly service: Service;
  private relockTimer?: NodeJS.Timeout;

  constructor(
    private readonly platform: SipDoorbellPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly config: DoorbellConfig,
    private readonly sip: SipClient,
  ) {
    const { Characteristic, Service } = platform.api.hap;

    accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, config.manufacturer ?? 'Homebridge')
      .setCharacteristic(Characteristic.Model, config.model ?? PLUGIN_NAME)
      .setCharacteristic(Characteristic.SerialNumber, `${config.serialNumber ?? accessory.UUID}-lock`);

    this.service = accessory.getService(Service.LockMechanism) ?? accessory.addService(Service.LockMechanism);
    this.service.setCharacteristic(Characteristic.Name, accessory.displayName);
    this.service.updateCharacteristic(Characteristic.LockCurrentState, Characteristic.LockCurrentState.SECURED);
    this.service.updateCharacteristic(Characteristic.LockTargetState, Characteristic.LockTargetState.SECURED);
    this.service.getCharacteristic(Characteristic.LockTargetState)
      .onSet(value => this.setTargetState(value));
  }

  /** Stops the relock timer. Called when Homebridge shuts down. */
  shutdown(): void {
    clearTimeout(this.relockTimer);
    this.relockTimer = undefined;
  }

  private setTargetState(value: CharacteristicValue): void {
    const { LockTargetState } = this.platform.api.hap.Characteristic;
    if (value === LockTargetState.SECURED) {
      this.lock();
      return;
    }
    this.unlock();
  }

  private unlock(): void {
    const log = this.platform.log;
    const name = this.accessory.displayName;
    const call = this.sip.call;
    // `answering` becomes `active` once any answer DTMF is sent.
    if (call?.state !== 'active' && call?.state !== 'answering') {
      log.warn('[%s] Can\'t unlock without an answered call', name);
      // Revert after HAP has applied the requested target state.
      setImmediate(() => this.lock());
      return;
    }

    log.info('[%s] Unlocking', name);
    call.answer()
      .then(() => call.sendDtmf(this.config.unlockDTMF!.trim()))
      .then(() => {
        const { LockCurrentState, LockTargetState } = this.platform.api.hap.Characteristic;
        if (this.service.getCharacteristic(LockTargetState).value !== LockTargetState.UNSECURED) {
          // Locked again while the digits were going out.
          return;
        }
        this.service.updateCharacteristic(LockCurrentState, LockCurrentState.UNSECURED);
        clearTimeout(this.relockTimer);
        this.relockTimer = setTimeout(() => this.lock(), RELOCK_MS);
      })
      .catch((err: unknown) => {
        log.error('[%s] Failed to send unlock DTMF:', name, err);
        this.lock();
      });
  }

  private lock(): void {
    const { LockCurrentState, LockTargetState } = this.platform.api.hap.Characteristic;
    clearTimeout(this.relockTimer);
    this.relockTimer = undefined;
    this.service.updateCharacteristic(LockTargetState, LockTargetState.SECURED);
    this.service.updateCharacteristic(LockCurrentState, LockCurrentState.SECURED);
  }
}
