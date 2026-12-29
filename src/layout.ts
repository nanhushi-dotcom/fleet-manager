/**
 * 布局标志：区分「APK 版」与「网页版」，用于安卓端专属的排布微调。
 *
 * 判定和 backend.ts 的双后端同一套路 —— **编译期常量，不做运行时探测**：
 *
 *   APK（`npm run apk` → `vite build --mode android`）读 .env.android，烘成 'apk'
 *   网页版（`npm run build` / 云端 dev server）读不到该文件 → undefined
 *
 * 于是「安卓版专属样式」在编译期就分流完了：网页版产物里这个判断恒为 false，
 * NAS 的布局不受任何影响。新增安卓专属差异时请一律用它，不要按域名或 UA 判断。
 */
export const IS_APK_LAYOUT = import.meta.env.VITE_LAYOUT === 'apk'
