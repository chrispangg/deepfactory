# Public website

- `apps/site/` is the public home page. Its build adds the demo and the docs. How to build it and retake its pictures: `apps/web/content/docs/developers/contributing.mdx`.
- Home page template rendering and GitHub repository URLs: `apps/site/test/site.test.ts`.
- What approvals, power cuts and Try again do: `apps/site/test/player.test.ts`. It must match what `packages/core/src/interrupted-run.ts` does, so change them together.
- The page by mouse, keyboard and touch, with reduced motion and without WebGL, the demo loading late, narrow screens, no requests to other sites, and no Three.js in `apps/web/out`: `apps/web/e2e/site.e2e.ts`. It needs `build:web`, `build:demo` and `build:site` first.
- No test looks at the picture. After changing `apps/site/src/scene/`, look at 390, 1280x720 and 1440x900 with the power on and off, and run `bun apps/site/stills.ts`.
- Speed depends on the graphics card. A machine without one draws about 35 frames a second at 1440x900.
- Chromium can't start WebGL on Origin CI's machines, so CI skips the 3D scene's test. Run `site.e2e.ts` yourself after changing `apps/site/src/scene/` or `page.ts`.
- The scene builder (`apps/site/runs.ts`) ignores stage-less events such as the Factory Foreman's own run; only stage `user_message` events start scene visits (demo recording canonical fields).
