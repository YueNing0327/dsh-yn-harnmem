export function provideDreamModelHost(ctx) {
    const existing = ctx.get?.('harnmemModelHost');
    if (existing != null) return existing;
    const host = Object.freeze({
        async hasRoute(provider, model) {
            const llm = ctx.get?.('llm');
            if (typeof llm?.stream !== 'function' || typeof llm.listModels !== 'function' || typeof llm.listProviders !== 'function') return false;
            if (!(await llm.listProviders()).some(entry => entry.id === provider)) return false;
            return (await llm.listModels(provider)).some(entry => entry.provider === provider && entry.id === model);
        },
    });
    ctx.provide?.('harnmemModelHost', host);
    return host;
}
