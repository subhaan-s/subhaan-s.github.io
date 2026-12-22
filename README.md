# subhaan-s.github.io

My personal page: a name, three links, and a black hole that your graphics chip computes live. It is plain HTML, CSS, JavaScript and WebGL2. No build step, no libraries, no tracking.

## The physics, in plain English

1. For every pixel, the page follows a ray of light backward from the camera into the scene.
2. Gravity bends the ray. Its path is the exact light-path equation for a non-rotating (Schwarzschild) black hole, solved step by step with a fourth-order Runge-Kutta method.
3. Rays that fall in never reach a light source, so they stay black. Together they form the shadow, which looks about 2.6 times wider than the hole itself.
4. Rays that escape show whatever star lies in their final, bent direction. That is why stars smear into arcs, and why a galaxy right behind the hole turns into a ring (an Einstein ring).
5. Rays that cross the disc pick up the light of its hot gas. Light from the far side is bent over the top and under the bottom, so you see the back of the disc as well.
6. Some light circles the hole before it escapes. It forms the thin bright ring that hugs the shadow.
7. The gas is hottest near the inner edge: white there, then gold, then deep red further out.
8. The gas orbits at up to half the speed of light. The side coming toward you looks brighter and bluer, the side moving away dimmer and redder. Gravity reddens all of it a little more.
9. Real: the light paths, the orbits, the colour shifts, the shape of everything you see. Artistic: the gas texture, the star map, the brightness and the playback speed.

## GitHub link

A link in the bottom-right corner opens this page's GitHub repository.

## How sharp is it

Tracing a ray through curved space for every pixel is expensive, so the page draws the black hole at a resolution it can hold at 60 frames per second and lets the browser stretch it to fit. A small window on a fast machine is drawn at 1.5 times the CSS pixels (the cap in `main.js`, `Math.min(devicePixelRatio || 1, 1.5)`); a big window on a laptop screen settles lower, and the page steps up or down on its own. `?debug` shows where it is. On a high-density screen that means the picture has fewer pixels than the screen, which softens it.

Two things give some of that back, without touching the physics. A small brightness-only sharpen in the last pass (`SHARPEN` in `LOOK`; set it to `0` to switch it off) works only while the picture is being stretched, only on bright, extended light such as the disc and the ring, and never goes outside the range of the pixels around it, so there are no halos, and dark sky and stars are left alone. And the page starts at a resolution guessed from the window size, instead of climbing to it over several seconds.

What it does not do: draw at the screen's full pixel count on a big retina window (that costs two to three times the GPU time), or shorten the temporal smoothing (the 110 millisecond time constant in `main.js`, in `frame()`), which is what keeps the stars from shimmering. Both are trade-offs you can make yourself if you have the GPU for it.

## Run it locally

Double-click `index.html`, or serve the folder:

```
python3 -m http.server
```

and open <http://localhost:8000>.

Drag to look around, scroll or pinch to zoom, double-click to reset. Arrow keys, `+` and `-` work too.

Handy URL flags: `?debug` shows the frame rate and resolution scale, `?scale=0.25` forces a resolution scale, `?t=20&still` freezes one moment.

## Edit it

| What | Where |
| --- | --- |
| Name, links | `index.html`, at the `EDIT ME` comments (the title and the description shown in link previews are at the top) |
| Text colours, accent, sizes, positions | the variables at the top of `style.css` |
| Look of the disc and sky | `LOOK` at the top of `sim.js` (temperature, brightness, bloom, grain, sharpening, ...) |
| Camera distance and drift | `VIEW` in `sim.js`. The idle path (`idlePath`) starts tilted about 14 degrees down and drifts between 11 and 21 |
| Button and panel text | `index.html`, at the `EDIT ME: the button and panel text` comment |
| Link preview picture | `og.png`, 1200 x 630. It is an image, so replace it if the name changes |

`sim.js` holds the shaders and the renderer. `main.js` holds the camera, input and page logic.

## Deploy to GitHub Pages

1. Create a public repository named exactly `subhaan-s.github.io`.
2. Push the contents of this folder to its `main` branch, including the empty `.nojekyll` file.
3. In the repository, open **Settings > Pages**. Under **Build and deployment**, choose **Deploy from a branch**, then `main` and `/(root)`, and save.
4. After a minute or two the site is live at <https://subhaan-s.github.io/>.
