// Renders video.html one frame at a time.
//
// The page draws itself from a time value (`render(t)`), so every frame is the same on
// every run, with no screen recorder and no dropped frames. From this directory:
//
//   npm i --no-save playwright-core
//   python3 music.py                        writes music.wav
//   CHROME=/path/to/chrome node render.mjs  writes frames/
//   CHROME=/path/to/chrome node render.mjs 12.5 33   only those seconds, to keys/
//   ffmpeg -framerate 30 -i frames/f%05d.jpg -i music.wav -c:v libx264 -crf 26 -preset slow \
//     -pix_fmt yuv420p -c:a aac -b:a 160k -shortest -movflags +faststart ../spoochie.mp4
//
// The README's demo.gif is seconds 4.5 to 27 of it, 10 fps, 760 wide, 48 colours. The
// palette is built from those frames plus the logo, so the dog keeps its cream and ginger
// (from a palette of the video alone it came out white and grey):
//
//   ffmpeg -ss 4.5 -t 22.5 -i ../spoochie.mp4 -loop 1 -t 6 -framerate 10 -i ../../spoochie.png \
//     -filter_complex "[0]fps=10,scale=760:-1:flags=lanczos,setsar=1[s];[1]scale=300:300:flags=neighbor,\
//     pad=760:428:230:64:color=0x1b7566,format=rgb24,setsar=1[l];[s][l]concat=n=2:v=1[c];\
//     [c]palettegen=max_colors=48:stats_mode=full" -frames:v 1 -update 1 palette.png
//   ffmpeg -ss 4.5 -t 22.5 -i ../spoochie.mp4 -i palette.png -filter_complex \
//     "[0]fps=10,scale=760:-1:flags=lanczos[v];[v][1]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" ../demo.gif
//
// clips/ holds the stock footage as frames, cut by clips.sh.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const FPS = 30;
const keys = process.argv.slice(2).map(Number);
const b = await chromium.launch({ executablePath: process.env.CHROME });
const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
await p.goto("file://" + process.cwd() + "/video.html");
await p.evaluate(() => document.fonts.ready);
const shot = async (t, path) => {
  await p.evaluate(t => window.render(t), t);
  await p.evaluate(() => Promise.all([...document.images].map(i => i.decode().catch(() => {}))));
  await p.screenshot({ path, type: path.endsWith(".png") ? "png" : "jpeg", ...(path.endsWith(".png") ? {} : { quality: 92 }) });
};
if (keys.length) {
  mkdirSync("keys", { recursive: true });
  for (const t of keys) await shot(t, `keys/k-${t.toFixed(1).padStart(5, "0")}.png`);
} else {
  const n = Math.round((await p.evaluate(() => window.DURATION)) * FPS);
  mkdirSync("frames", { recursive: true });
  for (let i = 0; i < n; i++) await shot(i / FPS, `frames/f${String(i).padStart(5, "0")}.jpg`);
}
await b.close();
