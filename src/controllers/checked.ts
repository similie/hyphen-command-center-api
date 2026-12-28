import {
  EllipsiesBaseModelUUID,
  EllipsiesController,
  IModelSeekValues,
  IModelUpdateValues,
  QueryAgent,
} from "@similie/ellipsies";

/**
 * A resource whose records are checked before they are saved or deleted,
 * whichever of the generated routes is used.
 */
export abstract class CheckedController<
  T extends EllipsiesBaseModelUUID,
> extends EllipsiesController<T> {
  /** Returns what may be saved. `ids` are the records it changes, if any. */
  protected async check(values: Partial<T>, _ids?: string[]): Promise<Partial<T>> {
    return values;
  }
  /** May refuse. Returns what is left to do once the records are gone. */
  protected async onRemoval(
    _ids: string[],
  ): Promise<(() => Promise<void>) | undefined> {
    return undefined;
  }

  private async idsFor(where: object) {
    const found = await new QueryAgent<T>(this.target, { where } as any).getObjects();
    return ((found ?? []) as T[]).map(({ id }) => id as string);
  }
  /** An id in a new record would write over the record that has it. */
  private checkNew(values: Partial<T>) {
    const { id: _id, ...rest } = (values ?? {}) as Partial<T> & { id?: unknown };
    return this.check(rest as Partial<T>);
  }

  public override async create(body: any): Promise<any> {
    if (!Array.isArray(body)) return super.create((await this.checkNew(body)) as any);
    const checked: Partial<T>[] = [];
    for (const values of body) checked.push(await this.checkNew(values));
    return super.create(checked as any);
  }
  public override async seek(body: IModelSeekValues<T>) {
    const initialValues = (await this.checkNew(body?.initialValues as Partial<T>)) as any;
    return super.seek({ ...body, initialValues });
  }
  public override async update(body: IModelUpdateValues<T>) {
    const ids = await this.idsFor((body?.query ?? {}) as object);
    const update = (await this.check((body?.update ?? {}) as Partial<T>, ids)) as any;
    return super.update({ ...body, update });
  }
  public override async updateOne(id: number, body: Partial<T>) {
    return super.updateOne(id, await this.check(body ?? {}, [String(id)]));
  }
  public override async destroy(body: any) {
    const ids = await this.idsFor(body ?? {});
    const then = await this.onRemoval(ids);
    const gone = await super.destroy(body);
    await then?.();
    return gone;
  }
  public override async destroyOne(id: any) {
    const then = await this.onRemoval([String(id)]);
    const gone = await super.destroyOne(id);
    await then?.();
    return gone;
  }
}
