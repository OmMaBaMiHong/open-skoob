/** Build target chooses website navigation; both targets share resource components. */
declare const __SKOOB_PLATFORM__: boolean | undefined;
export const isPlatformWebsite = typeof __SKOOB_PLATFORM__ !== "undefined" && __SKOOB_PLATFORM__;
export const LOCAL_CLIENT_URL = import.meta.env.VITE_CLIENT_URL || "http://localhost:9002";
/** 客户端发行包直链：下载按钮直接下包，不跳中间页（服务端 /downloads/client）。 */
export const CLIENT_DOWNLOAD_URL = "/downloads/client";
