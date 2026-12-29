import { EllipsiesExtends, Get } from "@similie/ellipsies";
import { DeviceSensor, Sensor } from "src/models/sensor";
import { checkSensorsUnused, forgetSource } from "src/services/check";
import { checkNoFlowsFrom } from "../services/flows/manage";
import { CheckedController } from "./checked";

@EllipsiesExtends("sensors")
export default class SensorController extends CheckedController<Sensor> {
  public constructor() {
    super(Sensor);
  }
  protected override async onRemoval(ids: string[]) {
    await checkSensorsUnused(ids);
    await checkNoFlowsFrom("sensor", ids);
    return () => forgetSource("sensor", ids);
  }

  /** On how many devices each sensor is. */
  @Get("/usage")
  public async usage(): Promise<{ sensor: string; devices: number }[]> {
    return DeviceSensor.onDevices()
      .select("d.sensor", "sensor")
      .addSelect("COUNT(DISTINCT d.device)::int", "devices")
      .groupBy("d.sensor")
      .getRawMany();
  }
}
