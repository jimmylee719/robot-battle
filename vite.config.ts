import { defineConfig } from 'vite';
import { devLeague } from './server/devLeague';

// base 用相對路徑：CrazyGames / Poki 會把遊戲放在子路徑下。
// devLeague：開發時的聯盟伺服器（非同步對戰），只在 `npm run dev` 有，不會打包進遊戲。
export default defineConfig({
  base: './',
  // 音效檔一律分開放（不內嵌進 JS）：第一次點擊後才下載，開場要載的檔案才不會變大
  build: { target: 'es2020', assetsInlineLimit: (file) => (file.endsWith('.mp3') ? false : undefined) },
  plugins: [devLeague()],
});
