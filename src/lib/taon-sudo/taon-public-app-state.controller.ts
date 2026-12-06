import {
  ContextsEndpointStorage,
  EndpointContext,
  GET,
  Query,
  Taon,
  TaonBaseController,
  TaonController,
  TaonPublicAppState,
} from 'taon/src';

@TaonController<TaonPublicAppStateController>({
  className: 'TaonPublicAppStateController',
})
export class TaonPublicAppStateController extends TaonBaseController<
  {},
  TaonPublicAppStateController
> {
  private contexts: EndpointContext[] = [];

  protected async afterAllCtxInited(options: {
    ctxStorage: ContextsEndpointStorage;
  }): Promise<void> {
    this.contexts = options.ctxStorage.arr;
  }

  @GET()
  getPublicAppState(
    @Query('contextName') contextName?: string,
  ): Taon.Response<TaonPublicAppState> {
    //#region @backendFunc
    return async () => {
      const context =
        this.contexts.find(item => item.contextName === contextName) ||
        this.contexts[0];
      if (!context) {
        throw new Error('No Taon application context is available.');
      }
      return context.dbAppState.getPublicState();
    };
    //#endregion
  }
}
