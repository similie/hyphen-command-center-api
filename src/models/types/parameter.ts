export enum ParameterValueOwnerBy {
  USER = "user",
  SYSTEM = "system",
  APPLICATION = "application",
  INTEGRATION = "integration",
  DEVICE = "device",
  /** For forwarders: every device in a site, or with a sensor. */
  SITE = "site",
  SENSOR = "sensor",
}

export enum DeviceConfigActionType {
  FUNCTION = "Function",
  VARIABLE = "Variable",
}
