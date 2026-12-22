# A black hole your device draws live

<a href="https://subhaan-s.github.io/"><img src="demo.webp" alt="The simulated black hole, tilting from a side view to a view from above" width="100%"></a>

**[Open it and drag it around](https://subhaan-s.github.io/)**

There's no video on that page. Your phone or laptop works out the whole picture while you watch.

## What did I build?

A black hole is an object in space whose gravity is so strong that light can't escape once it gets too close.

My website simulates one. A simulation is a computer using the real rules of nature to work out what something would look like. The rule I used is Einstein's: gravity bends light.

You can't see a black hole itself. You see the hot gas spinning around it, called the disc.

<img src="explained.jpg" alt="The black hole with labels: the shadow, the thin ring, the back of the disc, the bright side and the dim side" width="100%">

The gas closest to the hole moves at half the speed of light.

## How did I build it?

1. Your screen is made of tiny dots called pixels. For each one, the page follows a beam of light backward from your eye into space.
2. It moves the beam in small steps. At every step, gravity bends it a bit more.
3. Then it checks where the beam ended up. If it fell into the hole, the pixel is black. If it hit the gas, the pixel glows. If it got away, you see the sky it was heading for.
4. It does this for every pixel, around 60 times a second. That's a lot of work, so it runs on your graphics chip, the part of your device made for drawing pictures.
5. Slower devices follow fewer beams, so the page stays smooth on a phone.
6. Einstein's equations say exactly how big the black shadow should be. This one matches to within 0.1%.

The light, the speeds and the shapes follow real physics. The pattern in the gas and the positions of the stars are made up.

## How do you run it?

The easiest way is to [open the website](https://subhaan-s.github.io/). There's nothing to install.

To run your own copy, paste this into a terminal, the app where you type commands to your computer. You need Git and Python 3.

```bash
git clone https://github.com/subhaan-s/subhaan-s.github.io.git
cd subhaan-s.github.io
python3 -m http.server 8000
```

Then open http://localhost:8000 in your browser. Press `Ctrl + C` in the terminal to stop it.

Drag to look around, scroll to zoom, and double-click to reset the view.

## What would I like to do next?

- Make it spin. Real black holes are expected to spin, and that would push the shadow off to one side.
- Swap my made-up stars for a real map of the sky.

<details>
<summary>For engineers</summary>

<br>

- Light paths are Schwarzschild null geodesics, `d²x/dλ² = -3h²x/|x|⁵`, solved per pixel with RK4 and an adaptive step, up to 96 steps per ray.
- The disc runs from the innermost stable orbit (r = 6M) outward, with Keplerian speeds. Doppler and gravitational shift scale its brightness by g⁴.
- It's a WebGL2 fragment shader with temporal anti-aliasing, bloom and a resolution scaler that targets 60 fps.
- About 75 KB of HTML, CSS and JavaScript. No libraries, no build step, no tracking.
- Add `?debug` to the address to see the frame rate, or `?test=shadow` for the bare shadow used in the size check.

</details>
