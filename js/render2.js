// Elma-style renderer with real LGR art (ported from elma-imager's levRender/
// recRender/objRender, which in turn derive from the original game).
// Coordinate spaces:
//  - physics: y-up (=-level file y), meters  (the real game does the same)
//  - render:  level file coords, y-down canvas
window.EM = window.EM || {};

EM.Render2 = (function () {
  const V = EM.V;

  // Per-frame name cleaning is wasteful; compile the patterns once.
  const RE_OLP_PREFIX = /^OLP#\d+\s*/i;
  const RE_LEADNUM = /^\d+[\s:._-]+\s*/;
  const RE_SKY_WALL = /brick|stone/i;
  const RE_SKY_GROUND = /^(ground|brick|stone\d*)$/i;

  const mod = (v, m) => ((v % m) + m) % m;

  // CanvasPattern cache (per context + image) for tiled textures.
  const _patCache = new WeakMap(); // ctx -> Map(img -> CanvasPattern)
  function getPattern(ctx, img) {
    let m = _patCache.get(ctx);
    if (!m) { m = new Map(); _patCache.set(ctx, m); }
    let p = m.get(img);
    if (!p) { p = ctx.createPattern(img, "repeat"); m.set(img, p); }
    return p;
  }

  // Wall-material skies are drawn dimmed so the gameplay layer stays readable.
  // Pre-tint once instead of running a canvas filter over the whole sky every
  // frame (canvas filters are very expensive).
  function tintedSky(sky) {
    if (sky._tinted) return sky._tinted;
    const c = document.createElement("canvas");
    c.width = sky.width; c.height = sky.height;
    const cx = c.getContext("2d");
    cx.filter = "saturate(0.35) brightness(1.1)";
    cx.drawImage(sky.img, 0, 0);
    sky._tinted = c;
    return c;
  }

  // ------------------------------------------------------------------
  // Procedural realistic sky (default "sky" material): cached gradient with
  // horizon haze and sun glow, plus two parallax cloud layers drifting slowly.
  // ------------------------------------------------------------------
  let _skyGradient = null, _skyGradientKey = "";
  function getSkyGradient(w, h) {
    const key = w + "x" + h;
    if (_skyGradient && _skyGradientKey === key) return _skyGradient;
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d");
    const lg = g.createLinearGradient(0, 0, 0, h);
    lg.addColorStop(0, "#1a4f9e");
    lg.addColorStop(0.36, "#3c82d0");
    lg.addColorStop(0.70, "#8bc0e8");
    lg.addColorStop(1, "#d7e9f3");
    g.fillStyle = lg;
    g.fillRect(0, 0, w, h);
    // warm horizon haze
    const hz = g.createLinearGradient(0, h * 0.60, 0, h);
    hz.addColorStop(0, "rgba(255,250,236,0)");
    hz.addColorStop(1, "rgba(255,246,226,0.38)");
    g.fillStyle = hz;
    g.fillRect(0, h * 0.60, w, h * 0.40);
    // sun disc + glow in the upper right
    const sx = w * 0.78, sy = h * 0.10;
    const sun = g.createRadialGradient(sx, sy, 0, sx, sy, Math.min(w, h) * 0.6);
    sun.addColorStop(0, "rgba(255,252,238,0.95)");
    sun.addColorStop(0.07, "rgba(255,247,214,0.70)");
    sun.addColorStop(0.28, "rgba(255,238,190,0.22)");
    sun.addColorStop(1, "rgba(255,238,190,0)");
    g.fillStyle = sun;
    g.fillRect(0, 0, w, h);
    _skyGradient = c;
    _skyGradientKey = key;
    return c;
  }

  // Pre-scaled cloud layer tiles: scaling 1024x512 cloud images on every
  // drawImage is costly, so each layer is rendered once at its on-screen
  // tile size and then blitted 1:1.
  const _cloudTiles = new WeakMap(); // img -> Map("wxh" -> canvas)
  function getCloudTile(img, tileW, tileH) {
    let m = _cloudTiles.get(img);
    if (!m) { m = new Map(); _cloudTiles.set(img, m); }
    const key = tileW + "x" + tileH;
    let c = m.get(key);
    if (!c) {
      c = document.createElement("canvas");
      c.width = tileW; c.height = tileH;
      const g = c.getContext("2d");
      g.imageSmoothingEnabled = true;
      g.drawImage(img, 0, 0, tileW, tileH);
      m.set(key, c);
    }
    return c;
  }

  function drawProceduralSky(ctx, cam, s, w, h, imgs) {
    ctx.drawImage(getSkyGradient(w, h), 0, 0);
    const t = performance.now() * 0.001;
    const layer = (img, tileW, tileH, para, drift, alpha) => {
      if (!img) return;
      const tile = getCloudTile(img, tileW, tileH);
      const ox = Math.floor(mod(-cam.x * s * para + t * drift, tileW));
      const oy = Math.floor(mod(-cam.y * s * para * 0.5, tileH));
      ctx.save();
      ctx.globalAlpha = alpha;
      for (let y = oy - tileH; y < h; y += tileH) {
        for (let x = ox - tileW; x < w; x += tileW) {
          ctx.drawImage(tile, x, y);
        }
      }
      ctx.restore();
    };
    layer(imgs.cloudsB && imgs.cloudsB.img, 900, 450, 0.10, 3, 0.6);
    layer(imgs.cloudsA && imgs.cloudsA.img, 1500, 750, 0.22, 7, 0.95);
  }

  // ------------------------------------------------------------------
  // polygon containment tree (for correct ground fill with holes)
  // ------------------------------------------------------------------
  function isSub(v, outer) {
    function hits(a, b) {
      const left = Math.min(a[0], b[0]), right = Math.max(a[0], b[0]);
      if (v[0] < left || v[0] >= right) return false;
      const m = (b[1] - a[1]) / (b[0] - a[0]);
      const yint = m * (v[0] - a[0]) + a[1];
      return yint > v[1];
    }
    let n = 0;
    for (let z = 0; z < outer.length; z++) {
      if (hits(outer[z], outer[(z + 1) % outer.length])) n++;
    }
    return n % 2 !== 0;
  }

  function addPoly(vertices, tree) {
    const newTree = [];
    for (let x = 0; x < tree.length; x++) {
      if (isSub(vertices[0], tree[x].vertices)) {
        return addPoly(vertices, tree[x].inner);
      }
      if (isSub(tree[x].vertices[0], vertices)) {
        newTree.push(tree[x]);
        if (x + 1 === tree.length) tree.pop();
        else tree[x] = tree.pop();
        x--;
      }
    }
    tree[tree.length] = { vertices, inner: newTree };
  }

  // ------------------------------------------------------------------
  // level renderer: pre-renders the static level to an offscreen canvas
  // ------------------------------------------------------------------
  function LevelRenderer(level, imgs, picts, grassUps, grassDowns, renderScale, onProgress) {
    // When a progress callback is provided the tile rendering (the dominant
    // load cost) runs ASYNC in small batches, yielding to the event loop so
    // the loading screen can repaint and the progress bar can advance.
    // Without a callback (boot, tutorials — small levels) it renders
    // synchronously, exactly as before.
    let renderReady;
    const ready = new Promise((res) => { renderReady = res; });
    // solid polys in file coords
    const solidTree = [];
    const grassPolys = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const poly of level.polygons) {
      const pts = poly.pts;
      for (const [x, y] of pts) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      if (poly.grass) grassPolys.push(pts);
      else addPoly(pts, solidTree);
    }
    // small margin
    // Extend bounds so the baked sky texture covers every possible camera
    // position. The camera can be up to half a viewport (w/2/s ≈ 6.7 m)
    // beyond the terrain bbox, so the sky margin must exceed that; 16 m
    // covers it with room to spare.
    const EXT = 300 / 48;
    const EXTLR = 16; // wider for left/right (sky + camera half-view)
    minX -= EXTLR; maxX += EXTLR;
    maxY += EXT;
    // Check if level is enclosed on top (solid polys near top edge)
    let hasGroundAbove = false;
    for (const poly of level.polygons) {
      if (poly.grass) continue;
      for (const [px, py] of poly.pts) {
        if (Math.abs(py - minY) < 2) { hasGroundAbove = true; break; }
      }
      if (hasGroundAbove) break;
    }
    if (hasGroundAbove) minY -= EXT;

    // Extend the canvas to also cover sky-clipped pictures (walls/cliffs
    // placed beyond the terrain's bbox). Their extents come from the LGR
    // asset sizes; without this a background tile poking past the terrain
    // bounds would be clipped out of the baked static canvas.
    for (const p of level.pics) {
      if (p.clip !== "s") continue;
      let w = 0, h = 0;
      if (p.picture && imgs[p.picture]) { w = imgs[p.picture].width / 48; h = imgs[p.picture].height / 48; }
      else if (p.mask && imgs[p.mask]) { w = imgs[p.mask].width / 48; h = imgs[p.mask].height / 48; }
      if (w <= 0) continue;
      minX = Math.min(minX, p.x - 0.01);
      maxX = Math.max(maxX, p.x + w);
      minY = Math.min(minY, p.y - 0.01);
      maxY = Math.max(maxY, p.y + h);
    }

    // A level with no polygons yields infinite bounds; use a small empty box.
    if (!isFinite(minX) || !isFinite(minY) || !isFinite(maxX) || !isFinite(maxY)) {
      minX = -10; maxX = 10; minY = -10; maxY = 10;
    }

    // ---- grass strip placement (levRender calcGrassPoly) ----
    const grassPics = []; // {x, y, pict}
    for (const poly of grassPolys) calcGrassPoly(48, poly);

    // Pictures sorted once per clipping group (paint order: higher distance =
    // further back first; equal distance: higher .lev index first).
    const picsByClip = { s: [], g: [], u: [] };
    for (const clip of ["s", "g", "u"]) {
      picsByClip[clip] = level.pics
        .filter((p) => p.clip === clip)
        .sort((a, b) => (b.dist - a.dist) || (b.num - a.num));
    }

    function calcGrassPoly(scale, poly) {
      let minX = Infinity, maxX = -Infinity, minXi, maxXi;
      for (let z = 0; z < poly.length; z++) {
        if (minX !== (minX = Math.min(minX, poly[z][0]))) minXi = z;
        if (maxX !== (maxX = Math.max(maxX, poly[z][0]))) maxXi = z;
      }
      let maxW = 0;
      for (let z = minXi; z % poly.length !== maxXi; z++)
        maxW = Math.max(maxW, Math.abs(poly[z % poly.length][0] - poly[(z + 1) % poly.length][0]));
      let dir = -1;
      for (let z = poly.length + minXi; z % poly.length !== maxXi; z--)
        if (maxW !== (maxW = Math.max(maxW, Math.abs(poly[z % poly.length][0] - poly[(z - 1) % poly.length][0]))))
          dir = 1;
      function yAt(x) {
        for (let z = poly.length + minXi; z % poly.length !== maxXi; z += dir) {
          const from = poly[z % poly.length], to = poly[(z + dir) % poly.length];
          if (from[0] <= x && x < to[0]) {
            const m = (to[1] - from[1]) / (to[0] - from[0]);
            return m * (x - from[0]) + from[1];
          }
        }
        return poly[minXi][1];
      }
      // Work in pixels like the original
      let curX = poly[minXi][0] * scale, curY = poly[minXi][1] * scale;
      while (curX < maxX * scale) {
        let bestD = Infinity, bestA = null, bestI = -1;
        for (let a = 0; a < grassUps.length; a++) {
          if (curX + grassUps[a].width >= maxX * scale) continue;
          const dist = Math.abs(yAt((curX + grassUps[a].width) / scale) * scale - (curY - (grassUps[a].height - 41)));
          if (dist < bestD) { bestD = dist; bestA = grassUps; bestI = a; }
        }
        for (let a = 0; a < grassDowns.length; a++) {
          if (curX + grassDowns[a].width >= maxX * scale) continue;
          const dist = Math.abs(yAt((curX + grassDowns[a].width) / scale) * scale - (curY + (grassDowns[a].height - 41)));
          if (dist < bestD) { bestD = dist; bestA = grassDowns; bestI = a; }
        }
        if (!bestA) { curX++; continue; }
        const pict = bestA[bestI];
        const fall = (pict.height - 41) * (bestA === grassUps ? -1 : 1);
        const fcx = Math.floor(curX);
        const fcyTop = Math.floor(curY) - Math.ceil((pict.height - fall) / 2);
        grassPics.push({ x: fcx / scale, y: fcyTop / scale, pict });
        curX += pict.width;
        curY += fall;
      }
    }

    // ---- static level canvas ----
    // The static layer is baked at the finest scale (divisor of the screen
    // scale, so the upscale stays an exact integer ratio) whose backing store
    // fits a memory budget. 96 px/m is 1:1 on screen and is kept for every
    // normal level; only pathological community levels are baked coarser.
    const MAX_STATIC_BYTES = 512 * 1024 * 1024; // upper bound incl. tile padding
    const BASE_SCALE = renderScale || 96;
    // Static layer tiles: Chrome draws from canvases > ~6 Mpx at ~4 ms per
    // blit (30x slower than small canvases), so the layer is split into
    // CHUNK-sized tiles and blit() draws only the visible ones.
    const CHUNK = 2048;
    const scaleCandidates = [];
    for (const d of [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 96]) {
      const cand = BASE_SCALE / d;
      if (cand >= 1 && Number.isInteger(cand)) scaleCandidates.push(cand);
    }
    if (scaleCandidates.length === 0) scaleCandidates.push(96);
    let scale = scaleCandidates[scaleCandidates.length - 1];
    for (const cand of scaleCandidates) {
      const w = Math.ceil((maxX - minX) * cand);
      const h = Math.ceil((maxY - minY) * cand);
      const tilesX = Math.max(1, Math.ceil(w / CHUNK));
      const tilesY = Math.max(1, Math.ceil(h / CHUNK));
      if (tilesX * tilesY * CHUNK * CHUNK * 4 <= MAX_STATIC_BYTES) { scale = cand; break; }
    }
    let scaleIdx = scaleCandidates.indexOf(scale);

    // Chrome draws from canvases > ~6 Mpx at ~4 ms per blit (30x slower than
    // small canvases). To keep per-frame blit fast on every level, the static
    // layer is split into CHUNK-sized tiles; blit() draws only the visible
    // tiles, each a fast small-canvas copy.
    let cw = 0, ch = 0, tiles = [];

    function buildTile(ci, cj, sc) {
      const w = Math.min(CHUNK, Math.ceil((maxX - minX) * sc) - ci * CHUNK);
      const h = Math.min(CHUNK, Math.ceil((maxY - minY) * sc) - cj * CHUNK);
      const c = document.createElement("canvas");
      c.width = Math.max(1, w); c.height = Math.max(1, h);
      if (c.width !== Math.max(1, w) || c.height !== Math.max(1, h)) return null;
      const cx = c.getContext("2d");
      try {
        cx.fillStyle = "#FF0000";
        cx.fillRect(0, 0, 1, 1);
        const px = cx.getImageData(0, 0, 1, 1).data;
        // Pigment readback is not bit-exact on every GPU/color profile
        // (e.g. 254 instead of 255 for #FF0000): accept any opaque red.
        if (px[0] > 200 && px[1] < 80 && px[3] > 200) {
          cx.clearRect(0, 0, 1, 1); // remove the probe pixel
          return { canvas: c, ctx: cx, ci, cj, w, h };
        }
      } catch (e) { /* allocation failed */ }
      return null;
    }

    function allocateTiles(sc) {
      const nCW = Math.max(1, Math.ceil((maxX - minX) * sc / CHUNK));
      const nCH = Math.max(1, Math.ceil((maxY - minY) * sc / CHUNK));
      // Pathological bounds (corrupt levels) must not spawn millions of tiles.
      if (nCW * nCH > 4096) return null;
      const out = [];
      for (let cj = 0; cj < nCH; cj++) {
        for (let ci = 0; ci < nCW; ci++) {
          const t = buildTile(ci, cj, sc);
          if (!t) {
            // Release the partially allocated grid before retrying coarser.
            for (const o of out) { o.canvas.width = 0; o.canvas.height = 0; }
            return null;
          }
          out.push(t);
        }
      }
      cw = nCW; ch = nCH;
      return out;
    }

    // Oversized canvases fail SILENTLY in some browsers (the width/height
    // assignment is ignored), so every tile is probed above; on failure step
    // down to the next coarser scale and rebuild the grid.
    for (;;) {
      const allocated = allocateTiles(scale);
      if (allocated) { tiles = allocated; break; }
      if (scaleIdx >= scaleCandidates.length - 1) {
        console.error("could not allocate static level tiles");
        break;
      }
      scaleIdx++;
      scale = scaleCandidates[scaleIdx];
    }

    // Render every tile: drawStatic fills each tile's canvas with the
    // static level content (ground, grass, pictures) in that tile's region.
    // This is the dominant cost of level loading, so in the async path it
    // runs in ~10 ms time slices with a rAF yield between them: the loading
    // screen repaints and the progress bar advances, and a superseded load
    // can be cancelled instead of baking to completion.
    let done = 0;
    const total = tiles.length;
    let cancelled = false;

    function cancel() {
      if (cancelled) return;
      cancelled = true;
      renderReady();
    }

    // Release the baked tiles (called when a renderer is replaced).
    function dispose() {
      cancelled = true;
      renderReady();
      for (const t of tiles) { t.canvas.width = 0; t.canvas.height = 0; }
      tiles.length = 0;
      cw = ch = 0;
    }

    function drawOneTile(t) {
      const tx = minX + t.ci * CHUNK / scale;
      const ty = minY + t.cj * CHUNK / scale;
      drawStatic(t.ctx, tx, ty, t.w / scale, t.h / scale, scale);
    }

    if (onProgress && total > 0) {
      const renderBatch = () => {
        if (cancelled) return;
        const t0 = performance.now();
        while (done < total && performance.now() - t0 < 10) {
          try { drawOneTile(tiles[done]); }
          catch (e) { console.error("level bake failed for tile", done, e); }
          done++;
        }
        onProgress(done / total);
        if (done < total) {
          // rAF pauses in hidden tabs; a timeout keeps the bake progressing.
          if (document.hidden) setTimeout(renderBatch, 0);
          else requestAnimationFrame(renderBatch);
        } else renderReady();
      };
      requestAnimationFrame(renderBatch);
    } else {
      // sync path (boot/tutorial): unchanged behavior, no reentrancy issues
      for (; done < total; done++) drawOneTile(tiles[done]);
      renderReady();
    }

    // Sky pattern cache (built once per sky texture + scale). Declared before
    function drawStatic(c, x, y, w, h, s) {
      const pw = Math.floor(w * s), ph = Math.floor(h * s);

      // sky-clipped pictures (walls like stone3/brick, clouds, stars): baked
      // into the static canvas so they share the terrain's integer pixel
      // grid. They sit at fixed file positions inside the level bounds
      // (checked for every shipped level), so nothing is lost by baking.
      // They are drawn FIRST — in the original the sky-clipped phase gets
      // +10000 distance, so terrain always draws over them where they
      // overlap (a wall tile behind a ledge must not punch through).
      c.save();
      c.translate(-x * s, -y * s);
      drawPictures(picsByClip.s, c, s, x, y, w, h);
      c.restore();

      // Contact shadow between terrain and sky: stroke the terrain outline
      // BEFORE the ground covers it, so a soft dark rim remains outside the
      // terrain. Cheap at bake time and a big depth cue.
      if (solidTree.length) {
        c.save();
        c.lineCap = "round";
        c.lineJoin = "round";
        c.beginPath();
        (function outline(tree) {
          for (const node of tree) {
            const vs = node.vertices;
            c.moveTo((vs[vs.length - 1][0] - x) * s, (vs[vs.length - 1][1] - y) * s);
            for (let i = vs.length - 2; i >= 0; i--) c.lineTo((vs[i][0] - x) * s, (vs[i][1] - y) * s);
            c.closePath();
            outline(node.inner);
          }
        })(solidTree);
        c.strokeStyle = "rgba(0,0,0,0.28)";
        c.lineWidth = Math.max(3, 9 * s / 48);
        c.stroke();
        c.restore();
      }

      // solid ground: clip — compound path: viewport rect + reversed polygon
      // vertices; nonzero winding fills the terrain polygons (the rect runs
      // the other way, so it cancels inside each polygon and the ground
      // texture lands exactly on the terrain).
      c.save();
      c.beginPath();
      c.rect(0, 0, pw, ph);
      (function addClip(tree) {
        for (const node of tree) {
          const verts = node.vertices;
          c.moveTo(s * (verts[verts.length - 1][0] - x), s * (verts[verts.length - 1][1] - y));
          for (let z = verts.length - 2; z >= 0; z--) {
            c.lineTo(s * (verts[z][0] - x), s * (verts[z][1] - y));
          }
          c.closePath();
          addClip(node.inner);
        }
      })(solidTree);
      c.clip();
      const ground = imgs[level.ground] || imgs["ground"];
      // No solid polygons (empty/corrupt level): leave the sky visible
      // instead of flooding the whole tile with the ground texture.
      if (solidTree.length > 0) {
        // The ground texture is a 48 px/m asset: tile it scaled by s/48 so the
        // repeat period matches the world at any static canvas resolution
        // (otherwise a 96 px/m canvas makes the texture pack twice as dense).
        const gscale = s / 48;
        const gw = Math.max(1, Math.round(ground.width * gscale));
        const gh = Math.max(1, Math.round(ground.height * gscale));
        // Phase anchored to the WORLD origin (minX/minY), not the tile origin —
        // otherwise each chunk starts its own texture phase and the pattern
        // jumps at chunk borders while riding.
        const gpx = Math.floor(minX * s), gpy = Math.floor(minY * s);
        const goffsX = minX >= 0 ? gpx % gw : gw - (-gpx % gw);
        const goffsY = minY >= 0 ? gpy % gh : gh - (-gpy % gh);
        c.save();
        c.translate(-gw - goffsX, -gh - goffsY);
        c.scale(gscale, gscale);
        ground.repeat(c, (pw + gw * 2) / gscale, (ph + gh * 2) / gscale);
        c.restore();
      }

      // Faux-3D bevel: light the top-facing terrain edges, shade the
      // underside, plus a soft ambient-occlusion band along every edge.
      // Built once per tile at bake time, so the per-frame cost is zero.
      if (solidTree.length) {
        const lightPath = new Path2D();
        const darkPath = new Path2D();
        const aoPath = new Path2D();
        (function addEdges(tree, depth) {
          for (const node of tree) {
            const vs = node.vertices;
            // Shoelace sign in canvas (y-down) coords gives the winding.
            let area = 0;
            for (let i = 0; i < vs.length; i++) {
              const a = vs[i], b = vs[(i + 1) % vs.length];
              area += a[0] * b[1] - b[0] * a[1];
            }
            const cw = area > 0;
            for (let i = 0; i < vs.length; i++) {
              const a = vs[i], b = vs[(i + 1) % vs.length];
              const dx = b[0] - a[0], dy = b[1] - a[1];
              if (!dx && !dy) continue;
              const ax = (a[0] - x) * s, ay = (a[1] - y) * s;
              const bx = (b[0] - x) * s, by = (b[1] - y) * s;
              aoPath.moveTo(ax, ay); aoPath.lineTo(bx, by);
              // Holes (odd containment depth) have their interior outside the
              // terrain, so their bevel would be inverted: skip them.
              if (depth % 2 !== 0) continue;
              // normal pointing into the polygon interior
              const ny = cw ? dx : -dx;
              const p = ny > 0 ? lightPath : darkPath;
              p.moveTo(ax, ay); p.lineTo(bx, by);
            }
            addEdges(node.inner, depth + 1);
          }
        })(solidTree, 0);
        c.save();
        c.lineCap = "round";
        c.lineJoin = "round";
        c.strokeStyle = "rgba(0,0,0,0.16)";
        c.lineWidth = Math.max(4, 14 * s / 48);
        c.stroke(aoPath);
        c.strokeStyle = "rgba(255,241,206,0.42)";
        c.lineWidth = Math.max(1.5, 3.5 * s / 48);
        c.stroke(lightPath);
        c.strokeStyle = "rgba(0,0,0,0.40)";
        c.stroke(darkPath);
        c.restore();
      }
      // ground-clipped pictures
      c.save();
      c.translate(-x * s, -y * s);
      drawPictures(picsByClip.g, c, s, x, y, w, h);
      c.restore();

      // ---- grass (ported from elma-imager levRender.js) ----
      // On the original engine every grass polygon in the .lev gets a thin
      // qgrass-textured band along its top edge — the band is NOT the whole
      // polygon (those can be many metres tall and would fill the entire
      // terrain with green). Instead the fill is confined to the union of the
      // tuft sprites placed along the top edge, clipped to each sprite's
      // per-column top alpha (pict.borders). That yields a consistent
      // ~half-a-wheel-thick grass strip on every level, respecting the
      // ground/island boundaries. The tuft sprites themselves are drawn on top.
      const grass = imgs["qgrass"];
      // Bake-time cull: only tufts whose silhouette can touch this tile.
      const tufts = [];
      for (const gp of grassPics) {
        if (gp.x > x + w || gp.x + gp.pict.width / 48 < x ||
            gp.y - 0.5 > y + h || gp.y + gp.pict.height / 48 < y) continue;
        tufts.push(gp);
      }
      if (grass && tufts.length) {
        c.save();
        // clip = union of tuft silhouettes (top edge follows the per-column alpha)
        c.beginPath();
        for (const gp of tufts) {
          const b = gp.pict.borders;
          const gx = gp.x * s - x * s, gy = gp.y * s - y * s;
          const pw = gp.pict.width, ph = gp.pict.height;
          c.moveTo(gx, gy - 24 * s / 48);
          for (let z = 0; z < pw; z++) {
            const by = gy + ((b ? b[z] : 0) + 1) * s / 48;
            c.lineTo(gx + z * s / 48, by);
            c.lineTo(gx + (z + 1) * s / 48, by);
          }
          c.lineTo(gx + pw * s / 48, gy - 24 * s / 48);
          c.closePath();
        }
        c.clip();
        // tiled qgrass over the whole static canvas (already clipped + within
        // the ground clip, so it can only paint on the terrain)
        const gscale = s / 48;
        const gsw = Math.max(1, Math.round(grass.width * gscale));
        const gsh = Math.max(1, Math.round(grass.height * gscale));
        const gpx = Math.floor(minX * s), gpy = Math.floor(minY * s);
        const goffsX = minX >= 0 ? gpx % gsw : gsw - (-gpx % gsw);
        const goffsY = minY >= 0 ? gpy % gsh : gsh - (-gpy % gsh);
        c.save();
        c.translate(-gsw - goffsX, -gsh - goffsY);
        c.scale(gscale, gscale);
        grass.repeat(c, (pw + gsw * 2) / gscale, (ph + gsh * 2) / gscale);
        c.restore();
        c.restore();
      }
      // tuft sprites along the top edge of each grass polygon
      for (const gp of tufts) {
        c.save();
        c.translate(gp.x * s - x * s, gp.y * s - y * s);
        c.scale(s / 48, s / 48);
        gp.pict.drawAt(c);
        c.restore();
      }

      c.restore();

      // unclipped pictures
      c.save();
      c.translate(-x * s, -y * s);
      drawPictures(picsByClip.u, c, s, x, y, w, h);
      c.restore();

      // Baked atmosphere: warm sunlight from the upper-left, cool shade in
      // the lower-right. Defined in world space so neighbouring tiles join
      // seamlessly; one-time per tile, no per-frame filter.
      c.save();
      c.globalCompositeOperation = "overlay";
      const lg = c.createLinearGradient(
        (minX - x) * s, (minY - y) * s,
        (maxX - x) * s, (maxY - y) * s
      );
      lg.addColorStop(0, "rgba(255,196,120,0.18)");
      lg.addColorStop(0.55, "rgba(255,224,176,0.05)");
      lg.addColorStop(1, "rgba(40,70,160,0.16)");
      c.fillStyle = lg;
      c.fillRect(0, 0, pw, ph);
      c.restore();
    }

    // draw pictures of one clipping group into a context already in *scale space.
    // `pics` is pre-sorted once per LevelRenderer; each picture is culled
    // against the tile rect (x,y,w,h in file coords) before any path work.
    function drawPictures(pics, c, s, x, y, w, h) {
      const inTile = (pic, iw, ih) =>
        pic.x + iw / 48 >= x - 1 && pic.x <= x + w + 1 &&
        pic.y + ih / 48 >= y - 1 && pic.y <= y + h + 1;
      for (const pic of pics) {
        let img = pic.picture && imgs[pic.picture];
        if (img && img.drawAt) {
          if (!inTile(pic, img.width, img.height)) continue;
          c.save();
          c.translate(pic.x * s, pic.y * s);
          c.scale(s / 48, s / 48);
          img.drawAt(c);
          c.restore();
          continue;
        }
        img = pic.texture && imgs[pic.texture];
        const mask = pic.mask && imgs[pic.mask];
        if (img && img.drawAt && mask && mask.width) {
          if (!inTile(pic, mask.width, mask.height)) continue;
          // Masked texture fill. The texture is a 48 px/m asset: tile it
          // scaled by s/48 (like the ground). The phase is anchored to the
          // GLOBAL world pixel grid, exactly like the original engine
          // (textura2mutato: x % texture_width on the world column), NOT to
          // the per-sprite position — that is what keeps adjacent/overlapping
          // wall tiles seamless instead of showing a striped boundary between
          // them. Each sprite just clips a window of the same world-aligned
          // texture via its mask.
          const tex = img;
          const gscale = s / 48;
          const tw = tex.width, th = tex.height;
          const mwPx = mask.width * gscale, mhPx = mask.height * gscale;
          // world grid phase in native texture pixels (48 px/m base)
          const wx = Math.round(pic.x * 48), wy = Math.round(pic.y * 48);
          const phaseX = wx >= 0 ? wx % tw : tw - (-wx % tw);
          const phaseY = wy >= 0 ? wy % th : th - (-wy % th);
          c.save();
          c.translate(pic.x * s, pic.y * s);
          c.beginPath();
          c.rect(0, 0, mwPx, mhPx);
          c.clip();
          c.translate(-phaseX * gscale, -phaseY * gscale);
          c.scale(gscale, gscale);
          tex.repeat(c, (phaseX + mwPx / gscale + tw), (phaseY + mhPx / gscale + th));
          c.restore();
        }
      }
    }

    // blit the visible part of the static level to the screen canvas
    function blit(ctx, camF, s, w, h) {
      // Snap the camera to the static canvas pixel grid (scale px/m). The
      // static canvas is half the screen resolution, so drawing it with a
      // fractional source offset would re-sample it every frame (bilinear
      // blend) — that is what makes sprite/terrain borders shimmer and
      // "shake" while riding. Snapping to whole static pixels makes the
      // upscale exact: the layer moves in clean whole-pixel steps, like the
      // original game's integer-pixel renderer. The same snapped camera is
      // used for the bike/objects/ghosts (see _camSnap), so everything stays
      // on one grid and nothing slides relative to the terrain.
      // Snap the camera to the static pixel grid (whole source pixels). The
      // 2x upscale then samples exact pixels — crisp edges, no 1px shimmer
      // on terrain borders while riding. The bike/objects use the same
      // snapped camera, so nothing slides relative to the ground.
      const snap = scale;
      const camSnap = this._camSnap || (this._camSnap = { x: 0, y: 0 });
      camSnap.x = Math.round(camF.x * snap) / snap;
      camSnap.y = Math.round(camF.y * snap) / snap;

      // view in file coords: top-left (vx, vy), size (vw, vh); file y-down
      const vw = w / s, vh = h / s;
      const vx = camSnap.x - vw / 2, vy = camSnap.y - vh / 2;

      // Sky/background. Levels can use a ground-style material
      // ("ground", "brick", "stone1"...) as their backdrop: those are 48 px/m
      // textures tiled world-anchored and drawn 2x larger on a 96 px/m screen.
      // The default "sky" (and unknown names falling back to it) uses the
      // procedural realistic sky with drifting parallax clouds instead.
      const isGroundLike = RE_SKY_GROUND.test(level.sky);
      const sky = (isGroundLike && imgs[level.sky]) || null;
      if (sky) {
        const tw = sky.img.width, th = sky.img.height;
        const sMul = s / 48;
        const stw = tw * sMul, sth = th * sMul;
        // world-anchored phase: left/top of the view in screen px, mod tile
        const offsX = mod(Math.round(vx * s), stw);
        const offsY = mod(Math.round(vy * s), sth);
        // Wall-material skies are dimmed once, not filter-rendered per frame.
        const src = RE_SKY_WALL.test(level.sky) ? tintedSky(sky) : sky.img;
        const pat = getPattern(ctx, src);
        if (pat) {
          ctx.save();
          // Pattern origin at the same device position as the original tile
          // loop (image pixel 0 at -offs), so the sky stays world-anchored.
          ctx.translate(-offsX, -offsY);
          ctx.scale(sMul, sMul);
          ctx.fillStyle = pat;
          ctx.fillRect(offsX / sMul, offsY / sMul, w / sMul, h / sMul);
          ctx.restore();
        }
      } else {
        drawProceduralSky(ctx, camSnap, s, w, h, imgs);
      }

      // Static level content (ground, grass, ground/unclipped/sky pictures).
      // Render the static canvas with FULLY INTEGER source/destination rects:
      // the camera is already snapped to whole static pixels (so vx*scale is
      // an integer), and every scale ratio s/scale is an integer (SCALES are
      // divisors of 96). Any fractional remainder (minX offset, sub-pixel
      // camera) is dropped — exactly like the original integer renderer.
      if (tiles.length === 0) return;
      // Visible region in static-canvas pixels. Snap to WHOLE pixels: the
      // snapped camera makes vx*scale integer, but minX*scale is fractional,
      // so the region is rounded here and the sub-pixel remainder is carried
      // into the destination offset. That keeps every tile blit sampling
      // exact pixels (crisp edges, no shimmer) while the camera still moves
      // in 1-px steps.
      const viewLeft = Math.round(vx * scale - minX * scale);
      const viewTop = Math.round(vy * scale - minY * scale);
      const viewW = vw * scale, viewH = vh * scale;
      // iterate the tiles overlapping the viewport
      const tileW = CHUNK, tileH = CHUNK;
      const c0 = Math.max(0, Math.floor(viewLeft / tileW));
      const c1 = Math.min(cw - 1, Math.floor((viewLeft + viewW) / tileW));
      const r0 = Math.max(0, Math.floor(viewTop / tileH));
      const r1 = Math.min(ch - 1, Math.floor((viewTop + viewH) / tileH));
      for (let cj = r0; cj <= r1; cj++) {
        for (let ci = c0; ci <= c1; ci++) {
          const t = tiles[cj * cw + ci];
          if (!t) continue;
          // visible part of this tile in static-canvas px
          const sx0 = Math.max(ci * tileW, viewLeft);
          const sy0 = Math.max(cj * tileH, viewTop);
          const sx1 = Math.min(ci * tileW + t.w, viewLeft + viewW);
          const sy1 = Math.min(cj * tileH + t.h, viewTop + viewH);
          if (sx1 <= sx0 || sy1 <= sy0) continue;
          const sxs = sx0 - ci * tileW, sys = sy0 - cj * tileH;
          const sw = sx1 - sx0, sh = sy1 - sy0;
          // destination = the same visible span on screen (1:1 or 2x),
          // positioned by the tile's own origin — NOT stretched to CHUNK.
          const dx = (sx0 - viewLeft) * s / scale;
          const dy = (sy0 - viewTop) * s / scale;
          const dw = sw * s / scale, dh = sh * s / scale;
          ctx.drawImage(t.canvas, sxs, sys, sw, sh, dx, dy, dw, dh);
        }
      }
    }

    return {
      blit,
      cancel,
      dispose,
      bounds: { minX, minY, maxX, maxY },
      _canvas: tiles.length ? tiles[0].canvas : null,
      _staticScale: scale,
      _tiles: tiles,
      ready,
    };
  }

  // ------------------------------------------------------------------
  // objects (apple / exit / killer), animated
  // ------------------------------------------------------------------
  // Cached soft radial glow sprites (one tiny canvas per color).
  const _glowCache = new Map();
  function getGlow(r, g, b) {
    const key = r + "," + g + "," + b;
    let c = _glowCache.get(key);
    if (c) return c;
    c = document.createElement("canvas");
    c.width = c.height = 64;
    const g2 = c.getContext("2d");
    const grad = g2.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, `rgba(${r},${g},${b},0.55)`);
    grad.addColorStop(0.45, `rgba(${r},${g},${b},0.18)`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    g2.fillStyle = grad;
    g2.fillRect(0, 0, 64, 64);
    _glowCache.set(key, c);
    return c;
  }

  function drawObjects(ctx, game, imgs) {
    const frame = Math.floor(game.eddig * 70);
    const s = game.scale;
    const vw = game.view.w, vh = game.view.h;
    const cam = game.levelRenderer && game.levelRenderer._camSnap;
    const camX = cam ? cam.x : game.cam.x;
    const camY = cam ? cam.y : -game.cam.y;
    const halfW = vw / (2 * s) + 1, halfH = vh / (2 * s) + 1;
    const sc = s * 40 / 48;
    for (const obj of game.level.objects) {
      if (!obj.active) continue;
      if (obj.type === "start") continue;
      // viewport cull (sprite spans ±sc/2 px ≈ ±0.42 m around the object)
      if (obj.x < camX - halfW || obj.x > camX + halfW ||
          obj.y < camY - halfH || obj.y > camY + halfH) continue;
      const px = (obj.x - camX) * s + vw / 2;
      const py = (obj.y - camY) * s + vh / 2;
      let glow = null;
      if (obj.type === "apple") glow = getGlow(255, 76, 48);
      else if (obj.type === "exit") glow = getGlow(255, 190, 70);
      else if (obj.type === "killer") glow = getGlow(190, 80, 255);
      if (glow) {
        const pulse = 0.5 + 0.5 * Math.sin(frame * 0.18);
        const base = obj.type === "exit" ? 2.6 : 1.6;
        const gs = sc * (base + 0.4 * pulse);
        ctx.globalAlpha = 0.45 + 0.25 * pulse;
        ctx.drawImage(glow, px - gs / 2, py - gs / 2, gs, gs);
        ctx.globalAlpha = 1;
      }
      ctx.save();
      ctx.translate(px - sc / 2, py - sc / 2);
      ctx.scale(sc, sc);
      if (obj.type === "apple") {
        const img = obj.anim ? imgs["qfood2"] : imgs["qfood1"];
        const of = obj.anim ? 51 : 34;
        img.frame(ctx, frame % of, of);
      } else if (obj.type === "exit") {
        imgs["qexit"].frame(ctx, frame % 50, 50);
      } else if (obj.type === "killer") {
        imgs["qkiller"].frame(ctx, frame % 33, 33);
      }
      ctx.restore();
    }
  }

  // ------------------------------------------------------------------
  // bike + rider (port of elma-imager/recRender.js draw())
  // ------------------------------------------------------------------
  function skewimage(c, img, bx, by, br, ih, x1, y1, x2, y2, box) {
    const o = x2 - x1, a = y2 - y1;
    c.save();
    c.translate(x1, y1);
    c.rotate(Math.atan2(a, o));
    c.translate(-bx, -by * ih);
    c.scale(bx + br + Math.hypot(o, a), ih);
    img.draw(c);
    c.restore();
  }

  function drawBike(ctx, game, imgs, motor) {
    const m = motor || game.motor;
    const frame = Math.floor(game.eddig * 70);
    const scale = game.scale;

    const bikePx = fileToScreen(game, { x: m.bike.r.x, y: -m.bike.r.y });

    ctx.save();
    ctx.translate(bikePx.x, bikePx.y);
    ctx.scale(scale, scale); // y-down local space, like the original

    const bikeR = m.bike.rotation; // y-up physics rotation
    const leftX = m.left_wheel.r.x - m.bike.r.x;
    const leftY = m.left_wheel.r.y - m.bike.r.y;
    const leftR = m.left_wheel.rotation;
    const rightX = m.right_wheel.r.x - m.bike.r.x;
    const rightY = m.right_wheel.r.y - m.bike.r.y;
    const rightR = m.right_wheel.rotation;
    const headX = m.head_r.x - m.bike.r.x;
    const headY = m.head_r.y - m.bike.r.y;
    const turn = m.flipped_bike ? 1 : 0;

    // volt arm animation (recRender: lastVolt = [frame, isRight])
    const animlen = 28;
    let animpos = 0;
    let lastVolt = null;
    if (m.last_volt_time >= 0) {
      lastVolt = [Math.floor(m.last_volt_time * 70), m.last_volt_side >= 0];
      animpos = frame - lastVolt[0] < animlen ? (frame - lastVolt[0]) / animlen : 0;
    }
    const lastTurnF = m.last_turn_time >= 0 ? Math.floor(m.last_turn_time * 70) - 1 : -1;
    const turnpos = lastTurnF >= 0 && lastTurnF + 24 > frame ? (frame - lastTurnF) / 24 : 0;

    const backX = !turn ? rightX : leftX;
    const backY = !turn ? rightY : leftY;
    const backR = !turn ? rightR : leftR;
    const frontX = turn ? rightX : leftX;
    const frontY = turn ? rightY : leftY;
    const frontR = turn ? rightR : leftR;

    // Always draw both wheels. During turn animation, swap which is drawn
    // before vs after the bike body (z-layering). No wheel should disappear.
    if (turnpos <= 0.5) {
      wheel(ctx, imgs, backX, backY, backR);
      wheel(ctx, imgs, frontX, frontY, frontR);
    } else {
      wheel(ctx, imgs, frontX, frontY, frontR);
      wheel(ctx, imgs, backX, backY, backR);
    }

    ctx.save();
    ctx.rotate(-bikeR);
    if (turn) ctx.scale(-1, 1);
    if (turnpos > 0) ctx.scale(turnScale(turnpos), 1);

    let wx, wy, a, r;
    const hbarsX = -21.5, hbarsY = -17;
    ctx.save();
    ctx.scale(1 / 48, 1 / 48);
    // front suspension
    wx = turn ? rightX : leftX;
    wy = turn ? -rightY : -leftY;
    a = Math.atan2(wy, (turn ? -1 : 1) * wx) + (turn ? -1 : 1) * bikeR;
    r = Math.hypot(wx, wy);
    skewimage(ctx, imgs["susp1"], 2, 0.5, 5, 6, 48 * r * Math.cos(a), 48 * r * Math.sin(a), hbarsX, hbarsY);
    // rear suspension
    wx = turn ? leftX : rightX;
    wy = turn ? -leftY : -rightY;
    a = Math.atan2(wy, (turn ? -1 : 1) * wx) + (turn ? -1 : 1) * bikeR;
    r = Math.hypot(wx, wy);
    skewimage(ctx, imgs["susp2"], 0, 0.5, 5, 6, 9, 20, 48 * r * Math.cos(a), 48 * r * Math.sin(a));
    ctx.restore();

    // bike body sprite
    ctx.save();
    ctx.translate(-43 / 48, -12 / 48);
    ctx.rotate(-Math.PI * 0.197);
    ctx.scale(0.215815 * 380 / 48, 0.215815 * 301 / 48);
    imgs["bike"].draw(ctx);
    ctx.restore();

    // ---- kuski (rider): port of elma-classic KIRAJ320.CPP ----
    // All points are computed in the TRUE bike-local physics frame
    // (toLocal of real world deltas — body_r/head_r land exactly on their
    // physics spots), using sgn-aware KIRAJ320 offsets: hatra_f negates
    // the jobbra basis, which mirrors the OFFSET X only (Y is untouched).
    // Finished points are then x-negated once at draw time (mx) to cancel
    // the settled bike mirror scale(-1,1); mid-animation the envelope
    // cos(turnpos*pi) squashes the figure — the classic flat flip.
    const cosr = Math.cos(bikeR), sinr = Math.sin(bikeR);
    const toLocal = (p) => ({ x: p.x * cosr + p.y * sinr, y: p.x * sinr - p.y * cosr });
    const MX = (p) => ({ x: turn ? -p.x : p.x, y: p.y });
    const MM = 0.0045;
    const mca = Math.cos(0.62), msa = Math.sin(0.62);
    const bodyRaw = toLocal({ x: m.body_r.x - m.bike.r.x, y: m.body_r.y - m.bike.r.y });
    const headRaw = toLocal({ x: headX, y: headY });
    // canvas-space offset of "A*Mi + B*Mj" (LGR px -> meters, y-down):
    //   upright: ( A*mca - B*msa, -(A*msa + B*mca) )
    //   turned:  ( B*msa - A*mca, -(A*msa + B*mca) )   (exact X mirror)
    const offx = (A, B) => MM * (turn ? B * msa - A * mca : A * mca - B * msa);
    const offy = (A, B) => -MM * (A * msa + B * mca);
    const bodyOff = (A, B) => MX({ x: bodyRaw.x + offx(A, B), y: bodyRaw.y + offy(A, B) });

    const hip    = bodyOff(75, -47);   // csipo — the seat
    const sh     = bodyOff(47, 65);    // vall — arm anchor
    const shBody = bodyOff(41, 70);    // valltest — torso top
    const foot   = MX({ x: offx(-44, -94), y: offy(-44, -94) }); // pedal (labfej)
    const hbar   = MX({ x: offx(-25, 128), y: offy(-25, 128) }); // grip (fogantyu)

    // Draw order (KIRAJ320): head → thigh → shin → torso → upper arm → forearm
    // head: kidobozkerek(fejr, Fejsugar=0.238, alfa=bike rot) — upright square,
    // drawn at the mirrored true head position (lands on the red circle)
    const headDraw = MX(headRaw);
    ctx.save();
    ctx.translate(headDraw.x, headDraw.y);
    ctx.scale(2 * 0.238, 2 * 0.238);
    ctx.translate(-0.5, -0.5);
    if (imgs["head"]) imgs["head"].draw(ctx);
    ctx.restore();

    // legs: knee from circle intersection (comb 0.51 / labszar 0.51).
    // Inside the draw frame the turned figure is IDENTICAL to the upright
    // one (offsets were pre-mirrored, MX cancels the ctx mirror), so the
    // pick side never flips: +1 bends the knee forward in both directions.
    const knee = joint2(foot, hip, 0.51, 0.51, 1);
    kidobozL(ctx, imgs["q1thigh"], knee, hip, 0.14, 0.03, 0.1);
    kidobozL(ctx, imgs["q1leg"], foot, knee, 0.21, 0.03, 0.03);

    // torso: hip -> shoulder-body
    kidobozL(ctx, imgs["q1body"], hip, shBody, 0.2, 0.1, 0.05);

    // arm with the original volt swing (ugrasnagysag logic, KIRAJ320)
    let hand = { x: hbar.x, y: hbar.y };
    if (animpos > 0 && lastVolt) {
      // fellendit = 1 (swing up) iff NOT (right-volt XOR flipped)
      const fellendit = lastVolt[1] === !!turn ? 1 : 0;
      let alfa = 0, hosszit = 0.1;
      if (fellendit) {
        const hatar = 0.25, maxalfa = 2.7, maxh = -0.3;
        if (animpos < hatar) { alfa = maxalfa * animpos / hatar; hosszit = maxh * animpos / hatar + 1; }
        else { const mk = 1 - (animpos - hatar) / (1 - hatar); alfa = maxalfa * mk; hosszit = maxh * mk + 1; }
      } else {
        const hatar = 0.2, maxalfa = -1.6, maxh = 0.15;
        if (animpos < hatar) { alfa = maxalfa * animpos / hatar; hosszit = maxh * animpos / hatar + 1; }
        else { const mk = 1 - (animpos - hatar) / (1 - hatar); alfa = maxalfa * mk; hosszit = maxh * mk + 1; }
      }
      // game: kar.forgatas(-alfa) in world y-up; canvas angle is negated.
      // NO turn-flip here: base points are pre-mirrored (MX) and drawn
      // through the ctx mirror, which together reflect the swing arc
      // automatically; an extra negation reverses it (arm up instead of
      // down, elbow folding into the head).
      const phi = alfa;
      const cph = Math.cos(phi), sph = Math.sin(phi);
      const kx = hand.x - sh.x, ky = hand.y - sh.y;
      hand = {
        x: sh.x + (kx * cph - ky * sph) * hosszit,
        y: sh.y + (kx * sph + ky * cph) * hosszit,
      };
    }
    const elbow = joint2(sh, hand, 0.3444, 0.3234, 1);
    kidobozL(ctx, imgs["q1up_arm"], elbow, sh, 0.11, 0.08, 0.1);
    kidobozL(ctx, imgs["q1forarm"], hand, elbow, 0.076, 0.08, 0.1);

    ctx.restore(); // end rotate(-bikeR)
    ctx.restore(); // end translate+scale


  }

  function wheel(ctx, imgs, wheelX, wheelY, wheelR) {
    ctx.save();
    ctx.translate(wheelX, -wheelY);
    ctx.rotate(-wheelR);
    ctx.scale(38.4 / 48, 38.4 / 48);
    ctx.translate(-0.5, -0.5);
    imgs["wheel"].draw(ctx);
    ctx.restore();
  }

  function turnScale(x) {
    const result = -Math.cos(x * Math.PI);
    if (Math.abs(result) < 0.0001) return 0.0001;
    return result;
  }


  // ketkormetszete (VEKT2.CPP): circle-circle intersection for joints
  // (knee/elbow), clamped when segments can't reach. side = +1 picks the
  // "left of a→b" side in world y-up terms (canvas normal (uy, -ux)).
  function joint2(a, b, l1, l2, side) {
    const vx = b.x - a.x, vy = b.y - a.y;
    let l = Math.hypot(vx, vy);
    if (l >= l1 + l2) l = l1 + l2 - 1e-6;
    if (l1 >= l + l2) l1 = l + l2 - 1e-5;
    if (l2 >= l + l1) l2 = l + l1 - 1e-5;
    const ux = vx / l, uy = vy / l;
    const nx = uy, ny = -ux;
    const x = (l1 * l1 - l2 * l2 + l * l) / (2 * l);
    const m = Math.sqrt(Math.max(0, l1 * l1 - x * x));
    return { x: a.x + x * ux + m * nx * side, y: a.y + x * uy + m * ny * side };
  }

  // kidoboz (KIRAJ320.CPP): draw an image as an affine quad between local
  // points a→b — extended by tulloga/tullogb past the ends, full width
  // 2*szelesseg across, image perpendicular side as in the original's
  // non-mirrored case (the ctx scale(-1,1) handles the flipped bike).
  function kidobozL(c, img, a, b, szelesseg, tulloga, tullogb) {
    if (!img) return;
    const dx = b.x - a.x, dy = b.y - a.y;
    const l = Math.hypot(dx, dy);
    if (l < 1e-9) return;
    const ux = dx / l, uy = dy / l;
    const ax = a.x - ux * tulloga, ay = a.y - uy * tulloga;
    const bx = b.x + ux * tullogb, by = b.y + uy * tullogb;
    // v2fel = rot-90(vegys) * szelesseg (world y-up) == (-uy, ux) in canvas
    const px = -uy * szelesseg, py = ux * szelesseg;
    c.save();
    c.transform(bx - ax, by - ay, 2 * px, 2 * py, ax - px, ay - py);
    img.draw(c);
    c.restore();
  }

  // ------------------------------------------------------------------
  // ghost bike — semi-transparent bike from replay data
  // ------------------------------------------------------------------
  // Scratch motor reused by ghost drawing: a ghost only needs the pose
  // fields drawBike reads, and rebuilding the nested object every frame was
  // pure garbage.
  const _ghostMotor = {
    bike: { r: { x: 0, y: 0 }, rotation: 0, v: { x: 0, y: 0 }, angular_velocity: 0, radius: 0.3, mass: 200, inertia: 60.5, contact: 0 },
    left_wheel: { r: { x: 0, y: 0 }, rotation: 0, v: { x: 0, y: 0 }, angular_velocity: 0, radius: 0.4, mass: 10, inertia: 0.32, contact: 0 },
    right_wheel: { r: { x: 0, y: 0 }, rotation: 0, v: { x: 0, y: 0 }, angular_velocity: 0, radius: 0.4, mass: 10, inertia: 0.32, contact: 0 },
    head_r: { x: 0, y: 0 },
    body_r: { x: 0, y: 0 },
    flipped_bike: 0,
    last_volt_time: -100,
    last_volt_side: 1,
    last_turn_time: -100,
  };

  function drawGhostBike(ctx, game, ghostData, alpha) {
    if (!ghostData) return;
    const pose = EM.Recorder.interpolate(ghostData, game.eddig);
    if (!pose) return;

    const gm = _ghostMotor;
    gm.bike.r.x = pose.bx; gm.bike.r.y = pose.by;
    gm.bike.rotation = pose.rot;
    gm.left_wheel.r.x = pose.bx + pose.lx; gm.left_wheel.r.y = pose.by + pose.ly;
    gm.left_wheel.rotation = pose.wL;
    gm.right_wheel.r.x = pose.bx + pose.rx; gm.right_wheel.r.y = pose.by + pose.ry;
    gm.right_wheel.rotation = pose.wR;
    gm.head_r.x = pose.bx + pose.hx; gm.head_r.y = pose.by + pose.hy;
    gm.body_r.x = pose.bx + pose.bodyX; gm.body_r.y = pose.by + pose.bodyY;
    gm.flipped_bike = (pose.flags & 2) ? 1 : 0;

    ctx.save();
    ctx.globalAlpha = alpha;
    // NOTE: no ctx.filter here — CSS filters on canvas are very expensive on
    // many GPUs, and with two ghosts drawn every frame they can tank the fps.
    // The ghost is still distinguishable via globalAlpha.
    drawBike(ctx, game, game.imgs, gm);
    ctx.restore();
  }

  function drawGhost(ctx, game) {
    if (game.status === "replaying") return;
    // personal best ghost, then world record ghost
    drawGhostBike(ctx, game, game._ghostData, 0.35);
    drawGhostBike(ctx, game, game._worldRecordGhost, 0.25);
  }

  // ------------------------------------------------------------------
  // camera + screen helpers
  // ------------------------------------------------------------------
  // camera is stored in physics coords; file coords = (x, -y)
  function fileToScreen(game, f) {
    const s = game.scale;
    // Use the same camera the terrain was blitted with (snapped to the
    // static canvas pixel grid), so the bike/objects never slide relative
    // to the ground by a sub-pixel amount (that is what makes sprites and
    // their neighbours visibly vibrate against the background).
    const lr = game.levelRenderer;
    const camF = lr && lr._camSnap
      ? lr._camSnap
      : { x: game.cam.x, y: -game.cam.y };
    return {
      x: (f.x - camF.x) * s + game.view.w / 2,
      y: (f.y - camF.y) * s + game.view.h / 2,
    };
  }

  // ---- 7-segment timer (ported from elma-classic DIGIT.CPP / elma-miyoo timer.cpp) ----
  // Segments: 0=bottom, 1=bottom-left, 2=bottom-right, 3=top-left, 4=top-right, 5=middle, 6=top
  const DIGIT_SEGMENTS = {
    '0': [0,1,2,3,4,6],
    '1': [2,4],
    '2': [0,1,4,5,6],
    '3': [0,2,4,5,6],
    '4': [2,3,4,5],
    '5': [0,2,3,5,6],
    '6': [0,1,2,3,5,6],
    '7': [2,4,6],
    '8': [0,1,2,3,4,5,6],
    '9': [0,2,3,4,5,6],
  };

  function drawSegment(ctx, seg, x, y, lw, lh) {
    const t = Math.max(1, Math.round(lw * 0.18)); // line thickness
    switch (seg) {
      case 6: // top horizontal
        ctx.fillRect(x + 1, y, lw, t); break;
      case 5: // middle horizontal
        ctx.fillRect(x + 1, y + lh + 1, lw, t); break;
      case 0: // bottom horizontal
        ctx.fillRect(x + 1, y + 2 * lh + 2, lw, t); break;
      case 3: // top-left vertical
        ctx.fillRect(x, y + 1, t, lh); break;
      case 1: // bottom-left vertical
        ctx.fillRect(x, y + lh + 2, t, lh); break;
      case 4: // top-right vertical
        ctx.fillRect(x + lw + 1 - t, y + 1, t, lh); break;
      case 2: // bottom-right vertical
        ctx.fillRect(x + lw + 1 - t, y + lh + 2, t, lh); break;
    }
  }

  function drawDigit(ctx, ch, x, y, lw, lh) {
    const segs = DIGIT_SEGMENTS[ch];
    if (!segs) return;
    for (const s of segs) drawSegment(ctx, s, x, y, lw, lh);
  }

  function drawColon(ctx, x, y, lh) {
    const r = Math.max(1, Math.round(lh * 0.15));
    const cx1 = x + 1, cy1 = y + Math.round(lh * 0.5);
    const cy2 = y + Math.round(lh * 1.5) + 1;
    ctx.fillRect(cx1 - r, cy1 - r, r * 2, r * 2);
    ctx.fillRect(cx1 - r, cy2 - r, r * 2, r * 2);
  }

  // Format seconds -> "MM:SS:cc"
  function formatTime(sec) {
    const total = Math.max(0, Math.floor(sec * 100));
    const cs = total % 100;
    const s = Math.floor(total / 100) % 60;
    const m = Math.floor(total / 6000);
    if (m === 0) return `${String(s).padStart(2,'0')}:${String(cs).padStart(2,'0')}`;
    if (m < 10) return `${m}:${String(s).padStart(2,'0')}:${String(cs).padStart(2,'0')}`;
    return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}:${String(cs).padStart(2,'0')}`;
  }

  // Format seconds as "Xh XXm XXs" for total time display
  function formatTimeH(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2,'0')}m ${String(s).padStart(2,'0')}s`;
    return `${m}m ${String(s).padStart(2,'0')}s`;
  }

  // Draw a full 7-segment timer at (x, y) — "MM:SS:cc"
  function drawTimer(ctx, timeStr, x, y, scale) {
    const lh = Math.round(16 * scale); // digit line height
    const lw = Math.round(10 * scale); // digit line width
    const digitW = lw + 2;
    const colonGap = Math.round(4 * scale);
    const digitGap = Math.round(4 * scale);
    const digitStep = digitW + digitGap;
    const colonStep = digitW + colonGap;

    ctx.save();
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = "#e8f0ff";
    let cx = x;
    for (let i = 0; i < timeStr.length; i++) {
      const ch = timeStr[i];
      if (ch === ':') {
        drawColon(ctx, cx, y, lh);
        cx += colonStep;
      } else {
        drawDigit(ctx, ch, cx, y, lw, lh);
        cx += digitStep;
      }
    }
    ctx.restore();
  }

  // Exact pixel width drawTimer will occupy for a string.
  function timerWidth(timeStr, scale) {
    const digitW = Math.round(10 * scale) + 2;
    const digitGap = Math.round(4 * scale), colonGap = Math.round(4 * scale);
    let total = 0;
    for (const ch of timeStr) total += (ch === ":" ? digitW + colonGap : digitW + digitGap);
    return Math.max(0, total - digitGap);
  }

  // Translucent glass panel behind HUD elements (readability on any level).
  function hudPanel(ctx, x, y, w, h) {
    ctx.fillStyle = "rgba(6,10,20,0.55)";
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 7);
      ctx.fill();
    } else {
      ctx.fillRect(x, y, w, h);
    }
    ctx.strokeStyle = "rgba(130,150,190,0.20)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }

  function appleTotal(level) {
    if (level._appleTotal === undefined) {
      let n = 0;
      if (level.objects) for (const o of level.objects) if (o.type === "apple") n++;
      level._appleTotal = n;
    }
    return level._appleTotal;
  }

  // Draw the full HUD: left panel (best time + apples) + right timer
  function drawHud(ctx, game) {
    const m = game.motor;
    const w = game.view.w, h = game.view.h;
    const sc = h / 480; // scale factor relative to 640x480
    const uis = game.uiScale || 1; // font compensation when CSS-scaled down
    const timerScale = sc * 0.7;
    const timeStr = formatTime(game.status === "replaying" ? game.eddig : game.realTime);

    // ---- right: main timer (right edge fixed regardless of digit count) ----
    const tw = timerWidth(timeStr, timerScale);
    const tLh = Math.round(16 * timerScale);
    hudPanel(ctx, w - tw - 30, 10, tw + 20, 2 * tLh + 10);
    drawTimer(ctx, timeStr, w - tw - 20, 15, timerScale);

    // ---- left: best time + apple counter ----
    let panelBottom = 10;
    const bestEntry = EM.Win.getBest(game._levelFile);
    if (bestEntry) {
      const bestScale = timerScale * 0.8;
      const bstr = formatTime(bestEntry.best);
      const bw = timerWidth(bstr, bestScale);
      const blh = Math.round(16 * bestScale);
      hudPanel(ctx, 10, 10, bw + 20, 2 * blh + 10);
      drawTimer(ctx, bstr, 20, 15, bestScale);
      panelBottom = 10 + 2 * blh + 10;
    }
    const totalApples = appleTotal(game.level);
    const astr = `APPLES ${m.apple_count || 0}/${totalApples}`;
    ctx.font = `bold ${Math.round(13 * uis)}px ui-monospace, Menlo, monospace`;
    ctx.textAlign = "left";
    const aw = ctx.measureText(astr).width;
    hudPanel(ctx, 10, panelBottom + 8, aw + 20, Math.round(26 * uis));
    ctx.fillStyle = (m.apple_count || 0) === totalApples ? "#7ee081" : "#ffd54f";
    ctx.fillText(astr, 20, panelBottom + 8 + Math.round(18 * uis));

    // ---- replay overlay: big controls at bottom center ----
    if (game.status === "replaying") {
      const cx = w / 2;
      const by = h - 64;

      // speed indicator
      ctx.textAlign = "center";
      ctx.font = `bold ${Math.round(22 * uis)}px ui-monospace, Menlo, monospace`;
      if (game.replaySpeed === 0) {
        ctx.fillStyle = "#e57373";
        ctx.fillText("▮▮ PAUSED", cx, by - 50);
      } else if (game.replaySpeed < 0) {
        ctx.fillStyle = "#e57373";
        ctx.fillText(`◀◀ REWIND ${Math.abs(game.replaySpeed).toFixed(1)}x`, cx, by - 50);
      } else {
        ctx.fillStyle = "#ffd54f";
        ctx.fillText(`▶ ${game.replaySpeed.toFixed(1)}x`, cx, by - 50);
      }

      // mode indicator
      ctx.font = `${Math.round(14 * uis)}px ui-monospace, Menlo, monospace`;
      ctx.fillStyle = game.replayFrameMode ? "#a5d6a7" : "#78909c";
      ctx.fillText(game.replayFrameMode ? "[ FRAME BY FRAME ]" : "[ CONTINUOUS ]", cx, by - 28);

      // controls bar
      const ctrlY = by + 4;
      const items = [
        { key: "←", label: "rewind", active: game.replayArrowLeft },
        { key: "↓", label: "0.5x", active: game.replayArrowDown },
        { key: "SPACE", label: game.replayFrameMode ? "continue" : "frame mode", active: false },
        { key: "→", label: "2x", active: game.replayArrowRight },
        { key: "↑", label: "3x", active: game.replayArrowUp },
      ];
      ctx.font = `${Math.round(14 * uis)}px ui-monospace, Menlo, monospace`;
      const widths = items.map((it) => ctx.measureText(it.key).width + 16);
      const totalW = widths.reduce((a, b) => a + b, 0) + 20 * (items.length - 1);
      let ix = cx - totalW / 2;
      for (let k = 0; k < items.length; k++) {
        const item = items[k];
        const kw = widths[k];
        ctx.fillStyle = item.active ? "rgba(255,213,79,0.25)" : "rgba(255,255,255,0.08)";
        ctx.strokeStyle = item.active ? "#ffd54f" : "rgba(255,255,255,0.15)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(ix, ctrlY - 14, kw, 22);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = item.active ? "#ffd54f" : "#8a9ab0";
        ctx.textAlign = "center";
        ctx.fillText(item.key, ix + kw / 2, ctrlY + 2);
        // label below
        ctx.font = `${Math.round(10 * uis)}px ui-monospace, Menlo, monospace`;
        ctx.fillStyle = "#5a6a80";
        ctx.fillText(item.label, ix + kw / 2, ctrlY + 20);
        ctx.font = `${Math.round(14 * uis)}px ui-monospace, Menlo, monospace`;
        ix += kw + 20;
      }

      // N/P hint
      ctx.textAlign = "center";
      ctx.font = `${Math.round(12 * uis)}px ui-monospace, Menlo, monospace`;
      ctx.fillStyle = "#5a6a80";
      ctx.fillText("N/P — next/prev level  ·  M — menu", cx, by + 40);
      ctx.textAlign = "left";
    }

    // ---- rewind countdown ----
    if (game._rewindCountdown > 0) {
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = "rgba(0,0,0,0.6)";
      ctx.fillRect(w / 2 - 120, h / 2 - 40, 240, 80);
      ctx.font = "bold 48px ui-monospace, Menlo, monospace";
      ctx.textAlign = "center";
      ctx.fillStyle = "#ffd54f";
      ctx.fillText(game._rewindCountdown.toFixed(1), w / 2, h / 2 + 16);
      ctx.font = "14px ui-monospace, Menlo, monospace";
      ctx.fillStyle = "#cfd8ea";
      ctx.fillText("GET READY", w / 2, h / 2 + 36);
      ctx.restore();
    }

    // ---- overlays ----
    if (game.status === "dead") {
      const rewindsLeft = (game._rewindCount < 3 && game.realTime >= 30) ? 3 - game._rewindCount : 0;
      ctx.fillStyle = "rgba(0,0,0,0.45)";
      ctx.fillRect(0, 0, w, h);
      ctx.font = "bold 42px ui-monospace, Menlo, monospace";
      ctx.textAlign = "center";
      ctx.fillStyle = "#ff5a5a";
      ctx.fillText("KUSKI DIED", w / 2, h / 2 - 30);
      ctx.font = "16px ui-monospace, Menlo, monospace";
      ctx.fillStyle = "#cfd8ea";
      if (rewindsLeft > 0) {
        ctx.fillText(`Space rewind (${rewindsLeft} left, +5s penalty)`, w / 2, h / 2 + 10);
        ctx.fillStyle = "#7d8db0";
        ctx.fillText("R restart", w / 2, h / 2 + 34);
      } else {
        ctx.fillText("press R to restart", w / 2, h / 2 + 10);
      }
    } else if (game.status === "finished") {
      EM.Win.drawFinishScreen(ctx, game);
    }
  }

  // ------------------------------------------------------------------
  // wheel dust particles (world-anchored, fixed pool, no per-frame alloc)
  // ------------------------------------------------------------------
  const DUST_MAX = 72;
  const _dust = [];
  for (let i = 0; i < DUST_MAX; i++) _dust.push({ life: 0 });
  let _dustCursor = 0;
  function spawnDust(x, y, vx, vy, r) {
    const p = _dust[_dustCursor];
    _dustCursor = (_dustCursor + 1) % DUST_MAX;
    p.life = p.maxLife = 0.45;
    p.x = x; p.y = y; p.vx = vx; p.vy = vy; p.r = r;
  }
  function updateDust(dt) {
    if (dt <= 0) return;
    for (const p of _dust) {
      if (p.life <= 0) continue;
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy -= 6 * dt;   // drifts upward (file coords are y-down)
      p.vx *= 0.94;
      p.vy *= 0.94;
    }
  }
  function emitDust(game, dt) {
    if (dt <= 0 || game.status !== "riding") return;
    const m = game.motor;
    if (!m || !m.right_wheel) return;
    const speed = Math.hypot(m.bike.v.x, m.bike.v.y);
    const contact = Math.max(Number(m.left_wheel.contact) || 0, Number(m.right_wheel.contact) || 0);
    if (contact <= 0 || speed < 4) return;
    const w = m.flipped_bike ? m.left_wheel : m.right_wheel;
    const dir = m.bike.v.x >= 0 ? 1 : -1;
    const n = Math.min(3, 1 + Math.floor(speed / 8));
    for (let i = 0; i < n; i++) {
      spawnDust(
        w.r.x + (Math.random() - 0.5) * 0.3,
        -w.r.y + w.radius * 0.95,
        -dir * (1.5 + Math.random() * 2.5),
        -(0.5 + Math.random() * 1.5),
        0.05 + Math.random() * 0.09
      );
    }
  }
  function drawDust(ctx, game) {
    const s = game.scale, vw = game.view.w, vh = game.view.h;
    const cam = game.levelRenderer && game.levelRenderer._camSnap;
    const camX = cam ? cam.x : game.cam.x;
    const camY = cam ? cam.y : -game.cam.y;
    for (const p of _dust) {
      if (p.life <= 0) continue;
      const a = Math.max(0, p.life / p.maxLife);
      const px = (p.x - camX) * s + vw / 2;
      const py = (p.y - camY) * s + vh / 2;
      const r = p.r * s * (1.7 - a * 0.7);
      ctx.fillStyle = `rgba(214,201,172,${(a * 0.30).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ------------------------------------------------------------------
  // atmosphere & shadows (cached sprites; no per-frame filters)
  // ------------------------------------------------------------------
  let _shadowSprite = null;
  function getShadowSprite() {
    if (_shadowSprite) return _shadowSprite;
    const c = document.createElement("canvas");
    c.width = 128; c.height = 64;
    const g = c.getContext("2d");
    g.translate(64, 32);
    g.scale(1, 0.5);
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, 64);
    grad.addColorStop(0, "rgba(0,0,0,0.65)");
    grad.addColorStop(0.55, "rgba(0,0,0,0.28)");
    grad.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grad;
    g.fillRect(-64, -64, 128, 128);
    _shadowSprite = c;
    return c;
  }

  // Soft contact shadow under the live bike (fades out in the air). This is
  // purely cosmetic and costs one small drawImage per frame.
  function drawBikeShadow(ctx, game) {
    const m = game.motor;
    if (!m || !m.left_wheel || !m.right_wheel) return;
    const contact = Math.max(Number(m.left_wheel.contact) || 0, Number(m.right_wheel.contact) || 0);
    if (contact <= 0) return;
    const l = fileToScreen(game, { x: m.left_wheel.r.x, y: -m.left_wheel.r.y });
    const r = fileToScreen(game, { x: m.right_wheel.r.x, y: -m.right_wheel.r.y });
    const cx = (l.x + r.x) / 2;
    const cy = (l.y + r.y) / 2 + m.left_wheel.radius * game.scale * 0.85;
    const w = Math.max(46, Math.abs(l.x - r.x) + 34);
    const h = w * 0.3;
    ctx.save();
    ctx.globalAlpha = 0.5 * Math.min(1, contact);
    ctx.drawImage(getShadowSprite(), cx - w / 2, cy - h / 2, w, h);
    ctx.restore();
  }

  // Cached screen-space atmosphere: edge vignette + warm top light. One
  // drawImage per frame, no filters.
  let _vignette = null, _vignetteKey = "";
  function getVignette(w, h) {
    const key = w + "x" + h;
    if (_vignette && _vignetteKey === key) return _vignette;
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d");
    const r = g.createRadialGradient(w * 0.5, h * 0.48, Math.min(w, h) * 0.32,
                                    w * 0.5, h * 0.48, Math.max(w, h) * 0.75);
    r.addColorStop(0, "rgba(0,0,0,0)");
    r.addColorStop(0.75, "rgba(0,8,20,0.05)");
    r.addColorStop(1, "rgba(0,8,20,0.24)");
    g.fillStyle = r;
    g.fillRect(0, 0, w, h);
    // warm sun haze in the upper right
    const sun = g.createRadialGradient(w * 0.78, h * 0.10, 0, w * 0.78, h * 0.10, Math.max(w, h) * 0.55);
    sun.addColorStop(0, "rgba(255,236,190,0.16)");
    sun.addColorStop(0.35, "rgba(255,220,160,0.06)");
    sun.addColorStop(1, "rgba(255,220,160,0)");
    g.fillStyle = sun;
    g.fillRect(0, 0, w, h);
    // soft god rays from the sun corner (baked once into the overlay)
    g.save();
    g.translate(w * 0.78, h * 0.08);
    g.rotate(0.55);
    for (let i = 0; i < 6; i++) {
      const spread = (i - 2.5) * 26;
      const len = Math.max(w, h) * 1.1;
      const ray = g.createLinearGradient(0, 0, 0, len);
      ray.addColorStop(0, "rgba(255,244,210,0.05)");
      ray.addColorStop(1, "rgba(255,244,210,0)");
      g.fillStyle = ray;
      g.fillRect(spread - 12, 0, 24 + (i % 3) * 14, len);
    }
    g.restore();
    const l = g.createLinearGradient(0, 0, 0, h);
    l.addColorStop(0, "rgba(255,238,200,0.10)");
    l.addColorStop(0.28, "rgba(255,238,200,0)");
    l.addColorStop(1, "rgba(20,10,40,0.05)");
    g.fillStyle = l;
    g.fillRect(0, 0, w, h);
    _vignette = c;
    _vignetteKey = key;
    return c;
  }

  function draw(ctx, game, imgs) {
    // Effects timestep from game time (frozen while paused).
    let dt = game._fxT === undefined ? 0 : game.eddig - game._fxT;
    game._fxT = game.eddig;
    if (dt < 0 || dt > 0.1) dt = 0;
    emitDust(game, dt);
    updateDust(dt);

    ctx.fillStyle = "#0b1424";
    ctx.fillRect(0, 0, game.view.w, game.view.h);
    if (!game.levelRenderer) return;
    // Smooth (bilinear) upscale — preferred look; the static layer is built
    // at the render scale when it fits (96 px/m, 1:1) and at an integer
    // divisor otherwise (48 px/m, 2x). blit() snaps the camera to the
    // static pixel grid so the upscale is exact and nothing shimmers.
    game.levelRenderer.blit(ctx, { x: game.cam.x, y: -game.cam.y }, game.scale, game.view.w, game.view.h);
    drawObjects(ctx, game, imgs);
    drawDust(ctx, game);
    drawBikeShadow(ctx, game);
    drawBike(ctx, game, imgs);
    // Ghosts drawn ON TOP of the live bike so they stay visible even when
    // overlapping the rider (e.g. right after a restart both start at the
    // same spot and the ghost would otherwise be hidden underneath).
    drawGhost(ctx, game);
    // atmosphere under the HUD so text stays crisp
    ctx.drawImage(getVignette(game.view.w, game.view.h), 0, 0);
    drawMinimap(ctx, game);
    drawHud(ctx, game);
  }

  // ------------------------------------------------------------------
  // Minimap — inspired by the original Elasto Mania "view window"
  // (KIRAJ320.CPP kiview / ECSET.CPP kiteszview).
  //
  // The original shows a small framed inset centered on the rider that
  // renders surrounding terrain at a zoomed-out scale with:
  //   - light-blue sky background (viewegsor) — always visible
  //   - dark-blue terrain silhouettes (viewfoldsor)
  //   - colored dots for objects (viewfood, viewexit, viewkiller)
  //   - rider position dot (viewmotorindex)
  //   - green 1px border frame (keretindex)
  //
  // File coords are y-DOWN (sky=small y, ground=large y), same as canvas.
  // ------------------------------------------------------------------
  // Minimap terrain outline cached as a Path2D in world (file) coordinates:
  // built once per level and reused every frame under a transform, instead of
  // rebuilding the clip path from every polygon vertex 60 times a second.
  const _minimapPathCache = new WeakMap(); // level -> Path2D
  function getMinimapPath(level) {
    let path = _minimapPathCache.get(level);
    if (path) return path;
    const tree = [];
    for (const poly of level.polygons) {
      if (poly.grass) continue;
      addPoly(poly.pts, tree); // built in FILE coords
    }
    path = new Path2D();
    (function addClip(nodes) {
      for (const node of nodes) {
        const verts = node.vertices;
        path.moveTo(verts[verts.length - 1][0], verts[verts.length - 1][1]);
        for (let z = verts.length - 2; z >= 0; z--) path.lineTo(verts[z][0], verts[z][1]);
        path.closePath();
        addClip(node.inner);
      }
    })(tree);
    _minimapPathCache.set(level, path);
    return path;
  }

  function drawMinimap(ctx, game) {
    const level = game.level;
    const m = game.motor;
    if (!level || !level.polygons || !m || !m.bike) return;

    // --- inset geometry: bottom-left with generous margin ---
    const mw = 242;   // +10% from 220
    const mh = 121;   // +10% from 110
    const bx = 58;                          // 58px from left edge
    const by = game.view.h - mh - 58;       // 58px from bottom edge

    // --- zoom: tight view around rider (original shows ~10m radius) ---
    const worldHalfW = 10;
    const worldHalfH = worldHalfW * (mh / mw);
    const sc = mw / (2 * worldHalfW); // file-units → inset px

    const px = m.bike.r.x;            // rider file x (= physics x)
    const py = -m.bike.r.y;           // rider file y (file y-DOWN = -physics y-UP)
    const viewMinX = px - worldHalfW;
    const viewMinY = py - worldHalfH;

    // file coords are y-DOWN, canvas is y-DOWN → direct mapping (no flip)
    const mx = (x) => bx + (x - viewMinX) * sc;
    const my = (y) => by + (y - viewMinY) * sc;

    ctx.save();

    // --- clip to the inset box ---
    ctx.beginPath();
    ctx.rect(bx, by, mw, mh);
    ctx.clip();

    // --- sky background (light blue) ---
    ctx.fillStyle = "#59a4e1";
    ctx.fillRect(bx, by, mw, mh);

    // --- terrain: fill the cached world-space outline through a transform ---
    const solidPath = getMinimapPath(level);
    ctx.save();
    ctx.translate(bx, by);
    ctx.scale(sc, sc);
    ctx.translate(-viewMinX, -viewMinY);
    ctx.clip(solidPath);
    ctx.fillStyle = "#192841";  // dark blue terrain
    ctx.fillRect(viewMinX, viewMinY, mw / sc, mh / sc);
    ctx.restore();

    // --- objects as colored dots (viewfood/viewexit/viewkiller) ---
    if (level.objects) {
      for (const o of level.objects) {
        if (!o.active) continue;
        if (o.x < viewMinX || o.x > px + worldHalfW) continue;
        if (o.y < viewMinY || o.y > py + worldHalfH) continue;
        let col = null, r = 2.5;
        if (o.type === "apple") col = "#ff4444";
        else if (o.type === "exit") col = "#ff8800";
        else if (o.type === "killer") col = "#cc44ff";
        else if (o.type === "start") col = "#ffdd00";
        if (!col) continue;
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(mx(o.x), my(o.y), r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // --- rider dot (viewmotorindex) — always visible at center ---
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(mx(px), my(py), 3, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();

    // --- green border frame (keretindex) ---
    ctx.strokeStyle = "#22aa22";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(bx - 1, by - 1, mw + 2, mh + 2);

    // --- level name + number below the minimap ---
    const levelNum = (game.levelIndex != null) ? (game.levelIndex + 1) : 0;
    const rawName = level.name || '';
    const cleanName = rawName.replace(RE_OLP_PREFIX, '').replace(RE_LEADNUM, '');
    const isOlpLevel = game.activePack === "olp";
    const isElmapackLevel = game.activePack === "elmapack";
    const packSfx = game.activePack === "internal" ? '' :
                    game.activePack === "olp" ? ' (OLP)' :
                    game.activePack === "li" ? ' (LI)' :
                    game.activePack === "alp" ? ' (ALP)' :
                    game.activePack === "abula" ? ' (Abula)' :
                    game.activePack === "eol" ? ' (EOL)' :
                    game.activePack === "elmapack" ? ' (Elmapack)' : '';
    const suffix = packSfx;
    const uis = game.uiScale || 1;
    ctx.fillStyle = "#cfd8ea";
    ctx.font = "bold " + Math.round(12 * uis) + "px ui-monospace, Menlo, monospace";
    ctx.textAlign = "left";
    ctx.fillText(levelNum + ". '" + cleanName + "'" + suffix, bx, by + mh + 16);
  }

  // ------------------------------------------------------------------
  // Level select overlay (Tab)
  // ------------------------------------------------------------------
  function drawLevelSelect(ctx, game) {
    if (!game.showLevelSelect) return;
    const w = game.view.w, h = game.view.h;
    const isOlp = game.activePack === "olp";
    const isElmapack = game.activePack === "elmapack";
    const levels = isElmapack ? (game.elmapackLevels || []) :
                   isOlp ? EM.Main.OLP_LEVELS :
                   game.activePack === "li" ? EM.Main.LI_LEVELS :
                   game.activePack === "alp" ? EM.Main.ALP_LEVELS :
                   game.activePack === "abula" ? EM.Main.ABULA_LEVELS :
                   game.activePack === "eol" ? EM.Main.EOL_LEVELS :
                   EM.Main.LEVELS;
    const total = levels.length;
    const sc = h / 960;
    const uis = game.uiScale || 1; // UI font compensation when canvas is CSS-scaled down
    const uiFont = (px) => Math.round(px * sc * uis);

    // dark overlay
    ctx.fillStyle = "rgba(4,8,16,0.88)";
    ctx.fillRect(0, 0, w, h);

    // === ELMAPACK: per-gen column layout ===
    if (isElmapack && game.elmapackGenInfo && game.elmapackGenInfo.length > 0) {
      const genInfo = game.elmapackGenInfo;
      const genNames = game.elmapackGenNames || {};
      const numGens = genInfo.length;
      const cols = numGens;
      const maxRows = Math.max(...genInfo.map(g => g.count));

      // title
      let completed = 0, totalTime = 0;
      for (let ai = 0; ai < (game.elmapackNames || []).length; ai++) {
        const b = EM.Win.getBest(game.elmapackLevels[ai]);
        if (b) { completed++; totalTime += b.best; }
        else { totalTime += 600; }
      }
      const packLabel = "ELMAPACK · " + EM.Elmapack.getGroupLabel(game.elmapackGroupIdx);
      ctx.fillStyle = "#cfd8ea";
      ctx.font = "bold " + uiFont(20) + "px ui-monospace, Menlo, monospace"
      ctx.textAlign = "center";
      ctx.fillText(packLabel + "  ·  " + completed + "/" + total + " completed", w / 2, 38 * sc);

      // per-gen columns
      const cellW = Math.round(360 * sc);
      const cellH = Math.round(22 * sc);
      const headerH = Math.round(28 * sc);
      const gapX = Math.round(20 * sc);
      const gapY = Math.round(3 * sc);
      const totalW = cols * cellW + (cols - 1) * gapX;
      const startX = Math.round((w - totalW) / 2);
      const startY = Math.round(58 * sc);

      for (let col = 0; col < cols; col++) {
        const gi = genInfo[col];
        const gNames = genNames[gi.gen] || [];
        const lx = startX + col * (cellW + gapX);

        // column header
        const genCompleted = gNames.filter((nm, ri) => EM.Win.getBest(game.elmapackLevels[gi.startIdx + ri])).length;
        ctx.font = "bold " + uiFont(14) + "px ui-monospace, Menlo, monospace"
        ctx.textAlign = "center";
        ctx.fillStyle = genCompleted === gi.count ? "#7ddf7d" : "#ffd54f";
        ctx.fillText("ElmaPack " + gi.gen + "  (" + genCompleted + "/" + gi.count + ")", lx + cellW / 2, startY);
        ctx.textAlign = "left";

        // levels under header
        for (let row = 0; row < gi.count; row++) {
          const ly = startY + headerH + row * (cellH + gapY);
          const flatIdx = gi.startIdx + row;
          const nm = gNames[row] || ('Level ' + (row + 1));
          const best = EM.Win.getBest(game.elmapackLevels[flatIdx]);
          const isCursor = col === game.elmapackCursorGen && row === game.elmapackCursorInGen;

          if (isCursor) {
            ctx.fillStyle = "rgba(255,255,255,0.18)";
            ctx.fillRect(lx, ly, cellW, cellH);
          }

          const label = (row + 1) + ". " + nm;
          const timeStr = best ? formatTime(best.best) : "";
          ctx.font = uiFont(11) + "px ui-monospace, Menlo, monospace"

          if (best) {
            ctx.fillStyle = "#7ddf7d";
            ctx.textAlign = "left";
            ctx.fillText(label, lx + 6, ly + cellH * 0.68);
            ctx.textAlign = "right";
            ctx.fillText(timeStr, lx + cellW - 6, ly + cellH * 0.68);
          } else {
            ctx.fillStyle = "#6a7a94";
            ctx.textAlign = "left";
            ctx.fillText(label, lx + 6, ly + cellH * 0.68);
          }
          ctx.textAlign = "left";
        }
      }

      // total time banner
      ctx.fillStyle = "#ffd54f";
      ctx.font = "bold " + uiFont(22) + "px ui-monospace, Menlo, monospace"
      ctx.textAlign = "center";
      ctx.fillText("Total: " + formatTimeH(totalTime) + "  (" + completed + "/" + total + ")", w / 2, h - 55 * sc);

      // stats + controls
      const stats = EM.Main.getStats ? EM.Main.getStats() : { gamesPlayed: 0, totalPlayTime: 0 };
      ctx.fillStyle = "#5a6a80";
      ctx.font = uiFont(11) + "px ui-monospace, Menlo, monospace"
      ctx.fillText("played: " + stats.gamesPlayed + "  ·  time: " + formatTimeH(stats.totalPlayTime), w / 2, h - 38 * sc);
      ctx.fillText("↑↓ within gen  ·  ←→ between gens  ·  Enter select  ·  Tab / Esc close", w / 2, h - 22 * sc);
      ctx.textAlign = "left";
      return;
    }

    // === STANDARD FLAT 3-COLUMN GRID (all packs except elmapack) ===
    const pack = game.activePack;
    const prefixes = { olp: 'OLP', li: 'LI', alp: 'ALP', abula: 'Abula', eol: 'EOL' };
    const names = EM.Main.getPackNames(levels, prefixes[pack] || 'Level');
    const packLabel = pack === "olp" ? "OFFICIAL LEVEL PACK" :
                      pack === "li" ? "LOST INTERNALS" :
                      pack === "alp" ? "ALTERNATIVE LEVEL PACK" :
                      pack === "abula" ? "ABULA" :
                      pack === "eol" ? "ELMA ONLINE LEVELPACK" :
                      "INTERNAL LEVELS";

    // dark overlay
    ctx.fillStyle = "rgba(4,8,16,0.88)";
    ctx.fillRect(0, 0, w, h);

    // --- title: completed count ---
    let completed = 0, totalTime = 0;
    for (let i = 0; i < total; i++) {
      const b = EM.Win.getBest(levels[i]);
      if (b) { completed++; totalTime += b.best; }
      else { totalTime += 600; } // 10 minutes for uncompleted levels
    }
    ctx.fillStyle = "#cfd8ea";
    ctx.font = "bold " + uiFont(22) + "px ui-monospace, Menlo, monospace"
    ctx.textAlign = "center";
    ctx.fillText(packLabel + "  ·  " + completed + "/" + total + " completed", w / 2, 42 * sc);

    // --- level grid: column-major (levels fill DOWN each column) ---
    const packNameMap = { internal: "Internal", olp: "OLP", li: "LI", alp: "ALP", eol: "EOL", abula: "Abula" };
    const apiPack = packNameMap[pack] || null;
    const cols = 3;
    const rowsPerCol = Math.ceil(total / cols);
    const cellW = Math.round(380 * sc);
    const cellH = Math.round(22 * sc);
    const gapX = Math.round(14 * sc);
    const gapY = Math.round(3 * sc);
    const totalW = cols * cellW + (cols - 1) * gapX;
    const startX = Math.round((w - totalW) / 2);
    const startY = Math.round(68 * sc);

    // map grid position -> level index (column-major)
    function levelAt(col, row) {
      const idx = col * rowsPerCol + row;
      return idx < total ? idx : -1;
    }

    for (let col = 0; col < cols; col++) {
      for (let row = 0; row < rowsPerCol; row++) {
        const i = levelAt(col, row);
        if (i < 0) continue;
        const lx = startX + col * (cellW + gapX);
        const ly = startY + row * (cellH + gapY);

        const nm = names[i] || '';
        const best = EM.Win.getBest(levels[i]);
        const isCurrent = i === game.levelIndex;
        const isCursor = i === (game.levelSelectCursor || 0);

        // cell background
        if (isCursor) {
          ctx.fillStyle = "rgba(255,255,255,0.18)";
          ctx.fillRect(lx, ly, cellW, cellH);
        } else if (isCurrent) {
          ctx.fillStyle = "rgba(255,255,255,0.08)";
          ctx.fillRect(lx, ly, cellW, cellH);
        }

        // text — strip OLP#XX prefix from name if present
        const displayName = nm.replace(RE_OLP_PREFIX, '') || "...";
        const label = (i + 1) + ". " + displayName;
        const timeStr = best ? formatTime(best.best) : "";

        ctx.font = uiFont(11) + "px ui-monospace, Menlo, monospace"

        if (best) {
          ctx.fillStyle = "#7ddf7d";
          ctx.textAlign = "left";
          ctx.fillText(label, lx + 6, ly + cellH * 0.68);
          ctx.textAlign = "right";
          ctx.fillText(timeStr, lx + cellW - 6, ly + cellH * 0.68);
          // show gap to WR in gray after user time
          if (apiPack) {
            const wrTimeCs = EM.Main.getWrTime(apiPack, i + 1);
            if (wrTimeCs) {
              const diff = Math.max(0, best.best - wrTimeCs / 100);
              if (diff > 0.005) {
                const gapStr = "+" + formatTime(diff);
                const tw = ctx.measureText(timeStr).width;
                ctx.fillStyle = "#4a5a6a";
                ctx.fillText(gapStr, lx + cellW - 6 - tw - 12 * sc, ly + cellH * 0.68);
              }
            }
          }
        } else {
          // show WR time from elmaonline.net API (centiseconds) if no personal best
          let wrStr = "";
          if (apiPack) {
            const wrTimeCs = EM.Main.getWrTime(apiPack, i + 1);
            if (wrTimeCs) wrStr = formatTime(wrTimeCs / 100);
          }
          ctx.fillStyle = "#6a7a94";
          ctx.textAlign = "left";
          ctx.fillText(label, lx + 6, ly + cellH * 0.68);
          if (wrStr) {
            ctx.fillStyle = "#4a5a6a";
            ctx.textAlign = "right";
            ctx.fillText(wrStr, lx + cellW - 6, ly + cellH * 0.68);
          }
        }
        ctx.textAlign = "left";
      }
    }

    // --- total time banner ---
    ctx.fillStyle = "#ffd54f";
    ctx.font = "bold " + uiFont(28) + "px ui-monospace, Menlo, monospace"
    ctx.textAlign = "center";
    ctx.fillText("Total: " + formatTimeH(totalTime) + "  (" + completed + "/" + total + ")", w / 2, h - 70 * sc);

    // --- stats ---
    const stats = EM.Main.getStats ? EM.Main.getStats() : { gamesPlayed: 0, totalPlayTime: 0 };
    ctx.fillStyle = "#5a6a80";
    ctx.font = uiFont(12) + "px ui-monospace, Menlo, monospace"
    ctx.fillText("played: " + stats.gamesPlayed + "  ·  time: " + formatTimeH(stats.totalPlayTime), w / 2, h - 42 * sc);

    // --- controls hint ---
    ctx.fillText("↑↓←→ / click  ·  Enter select  ·  Tab / Esc close", w / 2, h - 20 * sc);
    ctx.fillStyle = "#3a4a5a";
    ctx.font = uiFont(10) + "px ui-monospace, Menlo, monospace"
    ctx.fillText("unfinished levels count as 10 min", w / 2, h - 6 * sc);
    ctx.textAlign = "left";
  }

  // ------------------------------------------------------------------
  // Elmapack group selection screen
  // ------------------------------------------------------------------
  function drawElmapackGroups(ctx, game) {
    if (!game.showElmapackGroups) return;
    const w = game.view.w, h = game.view.h;
    const sc = h / 960;
    const uis = game.uiScale || 1;
    const uiFont = (px) => Math.round(px * sc * uis);
    const groups = EM.Elmapack.ELMAPACK_GROUPS;
    const total = groups.length;
    const totalLvls = EM.Elmapack.totalLevels();

    // dark overlay
    ctx.fillStyle = "rgba(4,8,16,0.88)";
    ctx.fillRect(0, 0, w, h);

    // title
    ctx.fillStyle = "#cfd8ea";
    ctx.font = "bold " + uiFont(22) + "px ui-monospace, Menlo, monospace"
    ctx.textAlign = "center";
    ctx.fillText("ELMAPACK  ·  " + totalLvls + " levels", w / 2, 42 * sc);

    // grid: 3 columns, column-major
    const cols = 3;
    const rowsPerCol = Math.ceil(total / cols);
    const cellW = Math.round(380 * sc);
    const cellH = Math.round(30 * sc);
    const gapX = Math.round(14 * sc);
    const gapY = Math.round(6 * sc);
    const totalW = cols * cellW + (cols - 1) * gapX;
    const startX = Math.round((w - totalW) / 2);
    const startY = Math.round(72 * sc);

    for (let col = 0; col < cols; col++) {
      for (let row = 0; row < rowsPerCol; row++) {
        const i = col * rowsPerCol + row;
        if (i >= total) continue;
        const lx = startX + col * (cellW + gapX);
        const ly = startY + row * (cellH + gapY);
        const isCursor = i === game.elmapackGroupCursor;

        // background
        if (isCursor) {
          ctx.fillStyle = "rgba(255,255,255,0.18)";
          ctx.fillRect(lx, ly, cellW, cellH);
        }

        // label
        const label = EM.Elmapack.getGroupLabel(i);
        const groupTotal = EM.Elmapack.getGroupLevels(i).length;
        ctx.font = "bold " + uiFont(13) + "px ui-monospace, Menlo, monospace"
        ctx.fillStyle = isCursor ? "#ffd54f" : "#cfd8ea";
        ctx.textAlign = "left";
        ctx.fillText(label, lx + 8, ly + cellH * 0.38);
        ctx.font = uiFont(10) + "px ui-monospace, Menlo, monospace"
        ctx.fillStyle = "#6a7a94";
        ctx.fillText(groupTotal + " levels", lx + 8, ly + cellH * 0.72);
        ctx.textAlign = "left";
      }
    }

    // controls
    ctx.fillStyle = "#5a6a80";
    ctx.font = uiFont(12) + "px ui-monospace, Menlo, monospace"
    ctx.textAlign = "center";
    ctx.fillText("↑↓←→ / click  ·  Enter select  ·  Esc close", w / 2, h - 30 * sc);
    ctx.textAlign = "left";
  }

  // ------------------------------------------------------------------
  // WR Replays table — shows all levels with WR times, click to watch
  // ------------------------------------------------------------------
  function drawWrReplays(ctx, game) {
    if (!game.showWrReplays) return;
    const w = game.view.w, h = game.view.h;
    const total = EM.Main.LEVELS.length;
    const names = EM.Main.getPackNames(EM.Main.LEVELS, 'Level');
    const sc = h / 960;
    const uis = game.uiScale || 1;
    const uiFont = (px) => Math.round(px * sc * uis);

    ctx.fillStyle = "rgba(4,8,16,0.88)";
    ctx.fillRect(0, 0, w, h);

    ctx.textAlign = "center";
    ctx.fillStyle = "#ffd54f";
    ctx.font = "bold " + uiFont(22) + "px ui-monospace, Menlo, monospace"
    ctx.fillText("REPLAYS WR INTERNALS", w / 2, 42 * sc);

    const cols = 3;
    const rowsPerCol = Math.ceil(total / cols);
    const cellW = Math.round(380 * sc);
    const cellH = Math.round(22 * sc);
    const gapX = Math.round(14 * sc);
    const gapY = Math.round(3 * sc);
    const totalW = cols * cellW + (cols - 1) * gapX;
    const startX = Math.round((w - totalW) / 2);
    const startY = Math.round(68 * sc);

    function levelAt(col, row) {
      const idx = col * rowsPerCol + row;
      return idx < total ? idx : -1;
    }

    for (let col = 0; col < cols; col++) {
      for (let row = 0; row < rowsPerCol; row++) {
        const i = levelAt(col, row);
        if (i < 0) continue;
        const lx = startX + col * (cellW + gapX);
        const ly = startY + row * (cellH + gapY);

        const recNum = String(i + 1).padStart(2, "0");
        const nm = names[i] || ('Level ' + (i + 1));
        const isCursor = i === (game.wrCursor || 0);

        // try to get WR time from .rec file
        const wrEntry = game._wrTimes && game._wrTimes[recNum];
        const wrTime = wrEntry && wrEntry.duration;

        // background
        ctx.fillStyle = isCursor ? "rgba(255,213,79,0.15)" : "rgba(255,255,255,0.04)";
        ctx.fillRect(lx, ly, cellW, cellH);
        if (isCursor) {
          ctx.strokeStyle = "#ffd54f";
          ctx.lineWidth = 1;
          ctx.strokeRect(lx, ly, cellW, cellH);
        }

        const label = `${String(i + 1).padStart(2, "0")}  ${nm}`;
        ctx.fillStyle = isCursor ? "#ffd54f" : "#8a9ab0";
        ctx.font = uiFont(13) + "px ui-monospace, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.fillText(label, lx + 6, ly + cellH * 0.68);

        if (wrTime) {
          ctx.fillStyle = "#7ddf7d";
          ctx.textAlign = "right";
          ctx.fillText(formatTime(wrTime), lx + cellW - 6, ly + cellH * 0.68);
        }
        ctx.textAlign = "left";
      }
    }

    ctx.fillStyle = "#5a6a80";
    ctx.font = uiFont(12) + "px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    const wrReady = game._wrTimes && Object.keys(game._wrTimes).length > 0;
    ctx.fillText(wrReady ? "↑↓←→  ·  Enter watch replay  ·  Esc close"
                         : "loading WR replays…  ·  Esc close", w / 2, h - 16 * sc);
    ctx.textAlign = "left";
  }

  return { draw, LevelRenderer, fileToScreen, drawHud, drawLevelSelect, drawElmapackGroups, drawWrReplays };
})();
