import { PlatformConfig } from "homebridge";

export interface RoborockPlatformConfig extends PlatformConfig {
  email: string;
  password?: string;
  debugMode: boolean;
  baseURL?: string;
  // i18n catalog for device-provided switch names (roborockLib/i18n/<lang>).
  // Only affects display names — never accessory UUIDs or pairing.
  language?: string;
  encryptedToken?: string;
  skipDevices?: string | string[];
  matterDevices?: string | string[];
  // Devices whose Roborock scenes are bridged as Matter buttons. Absent
  // (legacy config) means enabled for every Matter device.
  matterSceneDevices?: string | string[];
  // Devices with a return-to-dock action switch on the existing HAP bridge.
  // Absent or empty means disabled, independently of the vacuum protocol.
  returnToDockDevices?: string | string[];
  // Devices with cleaning and error contact sensors on the existing HAP
  // bridge. Absent or empty means disabled.
  statusSensorDevices?: string | string[];
  currentRoomMqtt?: {
    enabled?: boolean;
    brokerUrl?: string;
    topic?: string;
    cleaningPollSeconds?: number;
  };
}
