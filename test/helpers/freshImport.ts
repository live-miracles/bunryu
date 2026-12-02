import { registerHooks } from 'node:module';

// Loads a module again, together with every relative module it imports, so module-level state
// (config read at load, caches) is built from the environment the test has just set up. ESM has
// no cache to clear, so each call gets a unique `?fresh=N` suffix that the resolve hook copies
// onto the file URLs imported by an already-suffixed module. Packages in node_modules and
// built-ins stay shared. Loading the same module twice gives two separate instances.
let counter = 0;
let hooked = false;

function hookOnce(): void {
    if (hooked) return;
    hooked = true;
    registerHooks({
        resolve(specifier, context, nextResolve) {
            const resolved = nextResolve(specifier, context);
            const tag = context.parentURL ? new URL(context.parentURL).search : '';
            if (
                tag.startsWith('?fresh=') &&
                resolved.url.startsWith('file:') &&
                !resolved.url.includes('/node_modules/')
            ) {
                return { ...resolved, url: resolved.url + tag };
            }
            return resolved;
        },
    });
}

export async function freshImport<T>(specifier: string, importerUrl: string): Promise<T> {
    hookOnce();
    const url = new URL(specifier, importerUrl);
    url.search = `?fresh=${++counter}`;
    return (await import(url.href)) as T;
}
