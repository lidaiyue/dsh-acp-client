import { proxiedFetch, resolveProxyUrl } from "./proxy.js";

export function overseasFetch(url, init) {
  const proxy = resolveProxyUrl();
  return proxy === undefined ? fetch(url, init) : proxiedFetch(url, init, proxy);
}

export function directFetch(url, init) {
  return fetch(url, init);
}
