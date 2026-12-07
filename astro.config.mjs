// @ts-check
import { defineConfig, sharpImageService } from 'astro/config';

import mdx from '@astrojs/mdx';

// https://astro.build/config
export default defineConfig({
  scopedStyleStrategy: 'class',
  integrations: [mdx()],
  image: {
    service: sharpImageService({
      jpeg: { quality: 78, mozjpeg: true, progressive: true },
      webp: { quality: 75, effort: 5 },
      avif: { quality: 48, effort: 4 },
    }),
  },
});