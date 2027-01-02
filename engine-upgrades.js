/* Bangla Limitless world rendering upgrades.
   Perlin terrain + vertex splat blending, Catmull-Rom roads, two-bone leg IK,
   Poisson-disk vegetation, animated water, instanced wind, procedural cloud /
   atmospheric sky, and GPU-side map/terrain chunk streaming. */
function installEngineUpgrades() {
  if (window.__banglaWorldUpgradesInstalled) return;
  window.__banglaWorldUpgradesInstalled = true;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (url === "maps/kushtia.json" || url.endsWith("/maps/kushtia.json")) {
      const response = await nativeFetch("maps/kushtia.json.gz", init);
      if (!response.ok) return response;
      const compressed = await response.arrayBuffer();
      const bytes = new Uint8Array(compressed);
      let jsonText;
      if (bytes.length > 2 && bytes[0] === 31 && bytes[1] === 139) {
        if (!("DecompressionStream" in window)) {
          throw new Error("এই browser-এ gzip map decompression support নেই");
        }
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
        jsonText = await new Response(stream).text();
      } else {
        jsonText = new TextDecoder().decode(bytes);
      }
      return new Response(jsonText, {
        status: response.status,
        headers: { "Content-Type": "application/json; charset=utf-8" }
      });
    }
    return nativeFetch(input, init);
  };

  const waterMeshes = [];
  const terrainChunks = new Map();
  const windMaterials = [];
  const ikLegs = [];
  let skyMesh = null;
  let terrainSeed = 173;

  const waterMaterial = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 } },
    vertexShader:
      "varying vec2 vUv;\n" +
      "void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}",
    fragmentShader:
      "uniform float uTime;\n" +
      "varying vec2 vUv;\n" +
      "void main(){\n" +
      " float a=sin(vUv.x*31.0+uTime*0.72)*0.5+0.5;\n" +
      " float b=cos(vUv.y*24.0-uTime*0.53+sin(vUv.x*8.0))*0.5+0.5;\n" +
      " float ripple=pow(max(0.0,a*b),5.0);\n" +
      " float shimmer=smoothstep(0.78,0.98,a*0.55+b*0.45);\n" +
      " vec3 deep=vec3(0.025,0.22,0.31);\n" +
      " vec3 shallow=vec3(0.055,0.39,0.48);\n" +
      " vec3 c=mix(deep,shallow,0.35+0.25*b);\n" +
      " c=mix(c,vec3(0.48,0.72,0.73),ripple*0.42+shimmer*0.08);\n" +
      " gl_FragColor=vec4(c,0.97);\n" +
      "}"
  });

  const terrainMaterial = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide
  });

  function addWaterSurface(poly) {
    if (!poly || poly.length < 3) return;
    const contour = poly.map(p => new THREE.Vector2(p.x, p.y));
    const faces = THREE.ShapeUtils.triangulateShape(contour, []);
    if (!faces.length) return;
    const positions = [];
    const uvs = [];
    const indices = [];
    for (const p of contour) {
      positions.push(p.x, 0.055, p.y);
      uvs.push(p.x * 0.025, p.y * 0.025);
    }
    for (const face of faces) indices.push(face[0], face[1], face[2]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, waterMaterial);
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    sc.add(mesh);
    waterMeshes.push(mesh);
  }

  const baseFlat = flat;
  flat = function(poly, y, hex) {
    const waterColor = currentMap === "dhaka-west" || currentMap === "lalbagh" ? "#557985" : "#3b8fc0";
    if (Math.abs(y - 0.05) < 0.0001 && hex === waterColor) {
      addWaterSurface(poly);
      return;
    }
    return baseFlat(poly, y, hex);
  };

  const baseLine = line;
  line = function(points, width, y, color, waterAware) {
    if (waterAware && points && points.length > 2) {
      const source = points.map(p => new THREE.Vector3(p.x, y, p.y));
      const curve = new THREE.CatmullRomCurve3(source, false, "centripetal", 0.45);
      const divisions = Math.max(12, (points.length - 1) * 8);
      const smooth = curve.getPoints(divisions).map(p => new THREE.Vector2(p.x, p.z));
      return baseLine(smooth, width, y, color, waterAware);
    }
    return baseLine(points, width, y, color, waterAware);
  };

  function boundsForMap() {
    const b = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    const add = (raw, start) => {
      for (let i = start; i < raw.length - 1; i += 2) {
        const x = Number(raw[i]), z = Number(raw[i + 1]);
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        b.minX = Math.min(b.minX, x); b.maxX = Math.max(b.maxX, x);
        b.minZ = Math.min(b.minZ, z); b.maxZ = Math.max(b.maxZ, z);
      }
    };
    (data.r || []).forEach(a => add(a, 1));
    (data.b || []).forEach(a => add(a, 1));
    (data.w || []).forEach(a => add(a, 0));
    (data.l || []).forEach(a => add(a, 0));
    (data.t || []).forEach(a => add(a, 0));
    if (!Number.isFinite(b.minX)) return { minX: -500, maxX: 500, minZ: -500, maxZ: 500 };
    const pad = 90;
    b.minX -= pad; b.maxX += pad; b.minZ -= pad; b.maxZ += pad;
    return b;
  }

  function poissonTrees() {
    const bounds = boundsForMap();
    const width = Math.max(1, bounds.maxX - bounds.minX);
    const depth = Math.max(1, bounds.maxZ - bounds.minZ);
    const target = Math.min(1650, Math.max(260, Math.round(Math.sqrt((data.b || []).length) * 11)));
    const minDistance = currentMap === "dhaka-west" || currentMap === "lalbagh" ? 31 : 25;
    const cell = minDistance / Math.SQRT2;
    const grid = new Map();
    const placed = [];
    let seed = ((data.b.length * 1664525) ^ (data.r.length * 1013904223) ^ 0x2f6e2b1) >>> 0;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const cellKey = (x, z) => Math.floor(x / cell) + "," + Math.floor(z / cell);
    const clearOfTrees = (x, z) => {
      const gx = Math.floor(x / cell), gz = Math.floor(z / cell);
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        const list = grid.get((gx + dx) + "," + (gz + dz));
        if (list) for (const p of list) if (Math.hypot(x - p.x, z - p.z) < minDistance) return false;
      }
      return true;
    };
    const isBlockedSite = (x, z) => {
      for (const w of waterRegions) {
        if (x >= w.x0 && x <= w.x1 && z >= w.z0 && z <= w.z1 && inPoly(w.p, x, z)) return true;
      }
      return blocked(x, z);
    };
    let attempts = 0;
    const maxAttempts = Math.min(90000, target * 48);
    while (placed.length < target && attempts++ < maxAttempts) {
      const x = bounds.minX + rand() * width;
      const z = bounds.minZ + rand() * depth;
      if (isBlockedSite(x, z) || !clearOfTrees(x, z)) continue;
      const item = { x, z, h: 5.2 + rand() * 4.1, r: 2.0 + rand() * 1.55 };
      tile(x, z).trees.push(item);
      placed.push(item);
      const k = cellKey(x, z);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(item);
    }
    return placed.length;
  }
  addMapTrees = poissonTrees;

  function addWindToMaterial(material) {
    if (!material || material.userData.__banglaWind) return;
    material.userData.__banglaWind = true;
    material.onBeforeCompile = function(shader) {
      shader.uniforms.uWindTime = { value: 0 };
      shader.vertexShader = shader.vertexShader.replace(
        "#include <common>",
        "#include <common>\nuniform float uWindTime;"
      );
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\n#ifdef USE_INSTANCING\n" +
        "float windPhase=uWindTime*0.75+instanceMatrix[3].x*0.017+instanceMatrix[3].z*0.019;\n" +
        "float windLift=max(position.y,0.0);\n" +
        "transformed.x+=sin(windPhase+position.y*1.7)*windLift*0.32;\n" +
        "transformed.z+=cos(windPhase*0.83+position.y*1.3)*windLift*0.16;\n" +
        "#endif"
      );
      material.userData.__windShader = shader;
    };
    const oldKey = material.customProgramCacheKey.bind(material);
    material.customProgramCacheKey = () => oldKey() + "|bangla-instanced-wind-v1";
    windMaterials.push(material);
    material.needsUpdate = true;
  }

  const baseAddTreeInstances = addTreeInstances;
  addTreeInstances = function(t) {
    baseAddTreeInstances(t);
    if (t.treeGroup) t.treeGroup.traverse(o => {
      if (o.isMesh && o.material) addWindToMaterial(o.material);
    });
  };

  const baseSetupHero = setupHero;
  setupHero = function(model) {
    baseSetupHero(model);
    ikLegs.length = 0;
    hero.updateMatrixWorld(true);
    model.updateMatrixWorld(true);
    const find = name => model.getObjectByName("mixamorig" + name);
    for (const side of ["Left", "Right"]) {
      const upper = find(side + "UpLeg");
      const lower = find(side + "Leg");
      const foot = find(side + "Foot") || find(side + "ToeBase") || find(side + "Toe_End");
      if (!upper || !lower || !upper.parent || !lower.parent) continue;
      const hipPos = upper.getWorldPosition(new THREE.Vector3());
      const kneePos = lower.getWorldPosition(new THREE.Vector3());
      const footPos = foot ? foot.getWorldPosition(new THREE.Vector3()) : kneePos.clone().add(new THREE.Vector3(0, -0.42, 0));
      const upperLength = Math.max(0.12, hipPos.distanceTo(kneePos));
      const lowerLength = Math.max(0.12, kneePos.distanceTo(footPos));
      const upperParentQ = upper.parent.getWorldQuaternion(new THREE.Quaternion());
      const lowerParentQ = lower.parent.getWorldQuaternion(new THREE.Quaternion());
      ikLegs.push({
        upper, lower, upperLength, lowerLength,
        upperInv: upperParentQ.clone().invert(),
        lowerInv: lowerParentQ.clone().invert(),
        upperParentQ, lowerParentQ,
        upperRest: upper.quaternion.clone(),
        lowerRest: lower.quaternion.clone(),
        phase: side === "Right" ? Math.PI : 0
      });
    }
  };

  const baseWalkHero = walkHero;
  walkHero = function(phase, moving) {
    baseWalkHero(phase, moving);
    if (ikLegs.length < 2) return;
    for (const leg of ikLegs) {
      if (!moving) {
        leg.upper.quaternion.copy(leg.upperRest);
        leg.lower.quaternion.copy(leg.lowerRest);
        continue;
      }
      const swing = Math.sin(phase + leg.phase);
      const lift = Math.max(0, Math.cos(phase + leg.phase)) * 0.19;
      const stride = swing * 0.22;
      const l1 = leg.upperLength, l2 = leg.lowerLength;
      const targetY = -(l1 + l2) + lift;
      const distance = Math.max(Math.abs(l1 - l2) + 0.001, Math.min(l1 + l2 - 0.001, Math.hypot(stride, targetY)));
      const hipCos = Math.max(-1, Math.min(1, (l1 * l1 + distance * distance - l2 * l2) / (2 * l1 * distance)));
      const kneeCos = Math.max(-1, Math.min(1, (l1 * l1 + l2 * l2 - distance * distance) / (2 * l1 * l2)));
      const hipAngle = Math.atan2(stride, -targetY) - Math.acos(hipCos);
      const kneeAngle = Math.PI - Math.acos(kneeCos);
      const qHip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), hipAngle);
      const qKnee = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), kneeAngle);
      leg.upper.quaternion.copy(leg.upperInv).multiply(qHip).multiply(leg.upperParentQ).multiply(leg.upperRest);
      leg.lower.quaternion.copy(leg.lowerInv).multiply(qKnee).multiply(leg.lowerParentQ).multiply(leg.lowerRest);
    }
  };

  function hashGrid(ix, iz) {
    let n = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + terrainSeed) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  }
  function perlin2(x, z) {
    const ix = Math.floor(x), iz = Math.floor(z);
    const fx = x - ix, fz = z - iz;
    const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const v = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
    const grad = (gx, gz, dx, dz) => {
      const angle = hashGrid(gx, gz) * Math.PI * 2;
      return Math.cos(angle) * dx + Math.sin(angle) * dz;
    };
    const lerp = (a, b, t) => a + (b - a) * t;
    const n00 = grad(ix, iz, fx, fz);
    const n10 = grad(ix + 1, iz, fx - 1, fz);
    const n01 = grad(ix, iz + 1, fx, fz - 1);
    const n11 = grad(ix + 1, iz + 1, fx - 1, fz - 1);
    return lerp(lerp(n00, n10, u), lerp(n01, n11, u), v) * 1.55;
  }
  function terrainFbm(x, z) {
    let value = 0, amplitude = 0.55, frequency = 1, total = 0;
    for (let octave = 0; octave < 4; octave++) {
      value += perlin2(x * frequency, z * frequency) * amplitude;
      total += amplitude;
      frequency *= 2.03;
      amplitude *= 0.5;
    }
    return value / total;
  }
  function smoothstep(a, b, x) {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }
  function blockedTerrain(x, z) {
    const ix = Math.floor(x / S), iz = Math.floor(z / S);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const t = tiles[(ix + dx) + "," + (iz + dz)];
      if (!t) continue;
      for (const seg of t.lines) {
        if (pointSegmentDistance(x, z, seg[0], seg[1], seg[2], seg[3]) < seg[4] * 0.5 + 10) return true;
      }
      for (const poly of t.b) {
        if (inPoly(poly, x, z) || polygonEdgeDistance(poly, x, z) < 7) return true;
      }
    }
    for (const w of waterRegions) {
      if (x >= w.x0 && x <= w.x1 && z >= w.z0 && z <= w.z1 && inPoly(w.p, x, z)) return true;
    }
    return false;
  }

  function createTerrainChunk(cx, cz) {
    const size = 256, segments = 16, step = size / segments;
    const positions = [], colors = [], indices = [];
    const grass = new THREE.Color(0x719d50);
    const forest = new THREE.Color(0x477e43);
    const soil = new THREE.Color(0x927b58);
    const sand = new THREE.Color(0xc1aa78);
    const swamp = new THREE.Color(0x527f78);
    for (let z = 0; z <= segments; z++) {
      for (let x = 0; x <= segments; x++) {
        const wx = cx + x * step, wz = cz + z * step;
        const broad = terrainFbm(wx * 0.006, wz * 0.006);
        const fine = terrainFbm(wx * 0.018 + 31.4, wz * 0.018 - 12.7);
        const moisture = terrainFbm(wx * 0.011 - 66.2, wz * 0.011 + 20.8);
        const masked = blockedTerrain(wx, wz);
        const height = masked ? -0.17 : -0.13 + Math.max(0, broad + 0.25) * 1.18 + Math.max(0, fine) * 0.18;
        positions.push(wx, height, wz);
        const soilWeight = smoothstep(0.08, 0.54, fine + broad * 0.22);
        const sandWeight = smoothstep(0.42, 0.78, broad + fine * 0.2) * (1 - soilWeight * 0.4);
        const forestWeight = smoothstep(0.12, 0.52, moisture) * 0.34;
        const swampWeight = smoothstep(0.35, 0.72, moisture) * (1 - smoothstep(0.1, 0.5, broad)) * 0.26;
        const color = grass.clone()
          .lerp(soil, soilWeight * 0.48)
          .lerp(sand, sandWeight * 0.34)
          .lerp(forest, forestWeight)
          .lerp(swamp, swampWeight);
        colors.push(color.r, color.g, color.b);
        if (x < segments && z < segments) {
          const a = z * (segments + 1) + x;
          const b = a + 1;
          const c = a + segments + 1;
          const d = c + 1;
          indices.push(a, c, b, b, c, d);
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, terrainMaterial);
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    sc.add(mesh);
    return mesh;
  }

  function syncTerrainChunks(px, pz) {
    const size = 256;
    const centerX = Math.floor(px / size) * size;
    const centerZ = Math.floor(pz / size) * size;
    const wanted = new Set();
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      const x = centerX + dx * size, z = centerZ + dz * size, key = x + "," + z;
      wanted.add(key);
      if (!terrainChunks.has(key)) terrainChunks.set(key, createTerrainChunk(x, z));
    }
    for (const [key, mesh] of terrainChunks) {
      if (wanted.has(key)) continue;
      sc.remove(mesh);
      mesh.geometry.dispose();
      terrainChunks.delete(key);
    }
  }

  function streamMapTiles(player) {
    const radius = 690;
    for (const key in tiles) {
      const t = tiles[key];
      if (!Number.isFinite(t.x) || !Number.isFinite(t.z)) {
        const cell = key.split(",").map(Number);
        t.x = (cell[0] + 0.5) * S;
        t.z = (cell[1] + 0.5) * S;
      }
      const near = Math.hypot(t.x - player.x, t.z - player.z) < radius;
      if (near) {
        if (!t.m && t.v.length) {
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute("position", new THREE.Float32BufferAttribute(t.v, 3));
          geometry.setAttribute("color", new THREE.Float32BufferAttribute(t.c, 3));
          geometry.computeVertexNormals();
          t.m = new THREE.Mesh(geometry, mat);
          sc.add(t.m);
        } else if (t.m && !t.m.parent) {
          sc.add(t.m);
        }
        if (t.m) t.m.visible = true;
        if (t.treeGroup && !t.treeGroup.parent) sc.add(t.treeGroup);
        t.objs.forEach(o => { if (!o.parent) sc.add(o); });
      } else {
        if (t.m && t.m.parent) {
          sc.remove(t.m);
          t.m.geometry.dispose();
          t.m = null;
        }
        if (t.treeGroup && t.treeGroup.parent) sc.remove(t.treeGroup);
        t.objs.forEach(o => { if (o.parent === sc) sc.remove(o); });
      }
    }
  }

  function createSky() {
    const skyMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSunDir: { value: new THREE.Vector3(-0.42, 0.62, -0.66).normalize() }
      },
      side: THREE.BackSide,
      depthWrite: false,
      vertexShader:
        "varying vec3 vDir;\n" +
        "void main(){vDir=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}",
      fragmentShader:
        "uniform float uTime;uniform vec3 uSunDir;varying vec3 vDir;\n" +
        "float hash21(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}\n" +
        "float noise21(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.0-2.0*f);return mix(mix(hash21(i),hash21(i+vec2(1.0,0.0)),f.x),mix(hash21(i+vec2(0.0,1.0)),hash21(i+vec2(1.0,1.0)),f.x),f.y);}\n" +
        "float fbm21(vec2 p){float v=0.0,a=0.53;for(int i=0;i<5;i++){v+=noise21(p)*a;p=p*2.03+vec2(7.1,3.7);a*=0.5;}return v;}\n" +
        "void main(){vec3 d=normalize(vDir);float up=max(d.y,0.0);\n" +
        " vec3 horizon=vec3(0.66,0.79,0.85);vec3 zenith=vec3(0.12,0.39,0.66);\n" +
        " vec3 sky=mix(horizon,zenith,smoothstep(-0.08,0.82,d.y));\n" +
        " float mu=max(dot(d,normalize(uSunDir)),0.0);float rayleigh=(0.55+0.45*mu*mu)*0.12;float mie=pow(mu,22.0)*0.72;\n" +
        " sky+=vec3(0.42,0.55,0.72)*rayleigh+vec3(1.0,0.76,0.49)*mie;\n" +
        " float cloudAlpha=0.0;float trans=1.0;\n" +
        " if(up>0.015){for(int i=0;i<10;i++){float fi=float(i);float layer=0.65+fi*0.075;vec2 q=d.xz/max(d.y,0.075)*layer+vec2(uTime*0.0025+fi*1.7,fi*3.9);float density=smoothstep(0.59,0.77,fbm21(q*1.28))*smoothstep(0.015,0.18,up)*(1.0-smoothstep(0.7,0.96,up));cloudAlpha+=density*trans*0.115;trans*=1.0-density*0.13;}}\n" +
        " sky=mix(sky,vec3(0.91,0.94,0.96),clamp(cloudAlpha,0.0,0.82));\n" +
        " gl_FragColor=vec4(sky,1.0);}"
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(760, 32, 20), skyMaterial);
    mesh.frustumCulled = false;
    mesh.renderOrder = -100;
    sc.add(mesh);
    sc.background = null;
    return mesh;
  }


  const baseBuild = build;
  let kushtiaBuildingCells = new Map();
  let kushtiaRoadCells = new Map();
  let kushtiaRailCells = new Map();
  let kushtiaRoadsProcessed = new Set();
  let kushtiaRoadChunksBuilt = new Set();
  let kushtiaBuildingChunksBuilt = new Set();
  let kushtiaTreeChunksBuilt = new Set();
  let kushtiaGeneratedChunks = new Set();

  const chunkKey = (x, z) => Math.floor(x / S) + "," + Math.floor(z / S);
  function addToBucket(map, key, value) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  }
  function buildKushtiaIndexes() {
    kushtiaBuildingCells = new Map();
    kushtiaRoadCells = new Map();
    kushtiaRailCells = new Map();
    kushtiaRoadsProcessed = new Set();
    kushtiaRoadChunksBuilt = new Set();
    kushtiaBuildingChunksBuilt = new Set();
    kushtiaTreeChunksBuilt = new Set();
    kushtiaGeneratedChunks = new Set();

    // Building index: keep the original map data, but group footprints by spatial cell.
    for (let i = 0; i < data.b.length; i++) {
      const raw = data.b[i];
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let j = 1; j < raw.length - 1; j += 2) {
        const x = raw[j], z = raw[j + 1];
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      }
      if (!Number.isFinite(minX)) continue;
      addToBucket(kushtiaBuildingCells, chunkKey((minX + maxX) * 0.5, (minZ + maxZ) * 0.5), { raw, id: i });
    }

    // Spline-sampled road segments are indexed by the cells they actually cross.
    for (let id = 0; id < data.r.length; id++) {
      const raw = data.r[id], points = pts(raw, 1);
      if (points.length < 2) continue;
      let length = 0;
      for (let i = 1; i < points.length; i++) length += points[i].distanceTo(points[i - 1]);
      const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(p.x, 0, p.y)), false, "centripetal", 0.45);
      const divisions = Math.max(points.length * 5, Math.min(1800, Math.ceil(length / 22)));
      const samples = curve.getPoints(divisions);
      for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i];
        if (Math.hypot(b.x - a.x, b.z - a.z) < 0.2) continue;
        const midX = (a.x + b.x) * 0.5, midZ = (a.z + b.z) * 0.5;
        const roadMeta = data.featureMeta && Array.isArray(data.featureMeta.roads) ? data.featureMeta.roads[id] || {} : {};
        const bridge = !!(roadMeta.isBridge || (roadMeta.bridge && roadMeta.bridge !== "no") || Number(roadMeta.layer) > 0);
        addToBucket(kushtiaRoadCells, chunkKey(midX, midZ), {
          a: new THREE.Vector2(a.x, a.z), b: new THREE.Vector2(b.x, b.z),
          width: Math.max(1, Number(raw[0]) || 5), roadId: id, bridge, bridgeLayer: Number(roadMeta.layer) || 1
        });
      }
    }

    // Rail paths are also sampled and streamed by cell.
    for (let id = 0; id < (data.t || []).length; id++) {
      const points = pts(data.t[id]);
      if (points.length < 2) continue;
      const meta = data.featureMeta && Array.isArray(data.featureMeta.railways) ? data.featureMeta.railways[id] || {} : {};
      const mode = String(meta.mode || "").toLowerCase();
      const elevated = mode === "metro" || !!meta.isElevated || ["subway", "light_rail", "monorail"].includes(String(meta.railwayType || "").toLowerCase());
      let length = 0;
      for (let i = 1; i < points.length; i++) length += points[i].distanceTo(points[i - 1]);
      const curve = new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(p.x, 0, p.y)), false, "centripetal", 0.45);
      const samples = curve.getPoints(Math.max(points.length * 2, Math.min(16000, Math.ceil(length / 2.1))));
      if (elevated && typeof bridgeRoutes !== "undefined") {
        const elevatedSamples = curve.getPoints(Math.max(2, Math.ceil(length / 24))).map(p => ({x:p.x,z:p.z,y:8.25}));
        if (elevatedSamples.length > 1) bridgeRoutes.push({samples:elevatedSamples,width:6.8,kind:"metro"});
      }
      let walked = 0;
      for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i], segLength = Math.hypot(b.x-a.x,b.z-a.z);
        if (segLength < 0.18) continue;
        const nextWalked = walked + segLength;
        const pier = elevated && Math.floor(nextWalked / 28) > Math.floor(walked / 28);
        walked = nextWalked;
        addToBucket(kushtiaRailCells, chunkKey((a.x + b.x) * 0.5, (a.z + b.z) * 0.5), {
          a: new THREE.Vector2(a.x, a.z), b: new THREE.Vector2(b.x, b.z), elevated, pier, railwayType: meta.railwayType || "rail", mode
        });
      }
    }
  }

  const HOUSE_PREFABS = ["modern_house", "apartment_building", "colorful_house"];
  const HOUSE_SOURCE_MESHES = new Map();
  const HOUSE_BATCH_TAG = "__banglaHouseBatch";
  let houseChunksBuilt = new Set();

  function findPrefabMeshes(model) {
    const found = [];
    if (!model) return found;
    model.updateMatrixWorld(true);
    model.traverse(node => {
      if (node.isMesh && node.geometry && node.material) found.push(node);
    });
    return found;
  }

  function getHouseInstanceMatrices(model, poly, mappedHeight) {
    const xs = poly.map(q => q.x), zs = poly.map(q => q.y);
    const width = Math.max(...xs) - Math.min(...xs);
    const depth = Math.max(...zs) - Math.min(...zs);
    if (!(width > 0.2 && depth > 0.2)) return null;

    // Keep every mesh/material from the supplied GLB and fit its plan to the mapped footprint.
    const object = model.clone(true);
    object.updateMatrixWorld(true);
    let bounds = new THREE.Box3().setFromObject(object);
    let size = bounds.getSize(new THREE.Vector3());
    if (!(size.x > 0.0001 && size.y > 0.0001 && size.z > 0.0001)) return null;

    const targetRatio = width / depth;
    const normalRatio = size.x / size.z;
    const rotatedRatio = size.z / size.x;
    if (Math.abs(Math.log(rotatedRatio / targetRatio)) < Math.abs(Math.log(normalRatio / targetRatio))) {
      object.rotation.y = Math.PI / 2;
    }
    object.updateMatrixWorld(true);
    bounds.setFromObject(object);
    size = bounds.getSize(new THREE.Vector3());

    const scaleXZ = Math.min(width * 0.94 / size.x, depth * 0.94 / size.z);
    // A mapped OSM height/level count controls vertical scale; unknown heights keep the model's natural proportion.
    const scaleY = Number.isFinite(mappedHeight) && mappedHeight > 2
      ? Math.max(scaleXZ * 0.7, Math.min(scaleXZ * 5.5, mappedHeight / size.y))
      : scaleXZ;
    const center = bounds.getCenter(new THREE.Vector3());
    object.position.set(-center.x * scaleXZ, -bounds.min.y * scaleY, -center.z * scaleXZ);
    object.scale.set(scaleXZ, scaleY, scaleXZ);

    const cx = (Math.min(...xs) + Math.max(...xs)) * 0.5;
    const cz = (Math.min(...zs) + Math.max(...zs)) * 0.5;
    const root = new THREE.Group();
    root.position.set(cx, 0, cz);
    root.add(object);
    root.updateMatrixWorld(true);

    const matrices = [];
    object.traverse(node => {
      if (!node.isMesh || !node.geometry || !node.material) return;
      node.updateWorldMatrix(true, false);
      matrices.push(node.matrixWorld.clone());
    });
    return matrices.length ? matrices : null;
  }

  function getHouseSourceMeshes(name) {
    if (HOUSE_SOURCE_MESHES.has(name)) return HOUSE_SOURCE_MESHES.get(name);
    const sources = findPrefabMeshes(TPL[name]);
    HOUSE_SOURCE_MESHES.set(name, sources);
    return sources;
  }

  function addKushtiaBuilding(raw, id, matricesByPrefab) {
    const poly = pts(raw, 1);
    if (poly.length < 3 || buildingOnRoad(poly)) {
      if (poly.length >= 3) roadBuildingsRemoved++;
      return false;
    }

    const xs = poly.map(q => q.x), zs = poly.map(q => q.y);
    const width = Math.max(...xs) - Math.min(...xs);
    const depth = Math.max(...zs) - Math.min(...zs);
    const area = Math.abs(THREE.ShapeUtils.area(poly));
    if (!(width > 0.2 && depth > 0.2 && area > 0.02)) return false;

    // Prefer real building:levels/height metadata; use footprint size only to choose a suitable prefab when tags are absent.
    const meta = data.featureMeta && Array.isArray(data.featureMeta.buildings) ? data.featureMeta.buildings[id] || {} : {};
    const floors = Number(meta.levels || raw[0]) || 0;
    const heightMeters = Number(meta.heightMeters) || (floors > 0 ? floors * 3.15 : 0);
    let index;
    if (floors >= 4 || heightMeters >= 14 || area >= 600) index = 1;
    else if (floors >= 1) index = id % 2 === 0 ? 0 : 2;
    else index = area >= 230 ? 1 : (id % 2 === 0 ? 0 : 2);

    const model = TPL[HOUSE_PREFABS[index]];
    if (!model) {
      console.error("Required 3D house prefab is unavailable:", HOUSE_PREFABS[index]);
      return false;
    }
    const matrices = getHouseInstanceMatrices(model, poly, heightMeters);
    if (!matrices) return false;
    matricesByPrefab[index].push(matrices);
    indexBuilding(poly);
    return true;
  }

function addHouseInstanceBatches(key, items) {
    const matricesByPrefab = [[], [], []];
    for (const item of items) addKushtiaBuilding(item.raw, item.id, matricesByPrefab);

    const cell = tile(...key.split(",").map(Number).map((n, i) => (n + 0.5) * S));
    const group = new THREE.Group();
    group.userData[HOUSE_BATCH_TAG] = true;
    for (let index = 0; index < HOUSE_PREFABS.length; index++) {
      const buildingMatrices = matricesByPrefab[index];
      if (!buildingMatrices.length) continue;
      const sourceMeshes = getHouseSourceMeshes(HOUSE_PREFABS[index]);
      // One instanced batch per child mesh preserves every piece of the original GLB.
      for (let meshIndex = 0; meshIndex < sourceMeshes.length; meshIndex++) {
        const source = sourceMeshes[meshIndex];
        const matrices = buildingMatrices
          .map(parts => parts[meshIndex])
          .filter(Boolean);
        if (!source || !matrices.length) continue;
        const batch = new THREE.InstancedMesh(source.geometry, source.material, matrices.length);
        batch.name = "realistic-house-glb-" + HOUSE_PREFABS[index] + "-mesh-" + meshIndex;
        batch.frustumCulled = false;
        batch.castShadow = true;
        batch.receiveShadow = true;
        batch.renderOrder = source.renderOrder || 0;
        for (let i = 0; i < matrices.length; i++) batch.setMatrixAt(i, matrices[i]);
        batch.instanceMatrix.needsUpdate = true;
        group.add(batch);
      }
    }
    if (group.children.length) {
      sc.add(group);
      cell.objs.push(group);
    }
  }

  function buildTaggedRoadBridge(roadId,width,layer) {
    const raw=data.r[roadId];if(!raw||raw.length<5)return;
    const points=pts(raw,1);if(points.length<2)return;
    const curve=new THREE.CatmullRomCurve3(points.map(p=>new THREE.Vector3(p.x,0,p.y)),false,"centripetal",0.45);
    const samples=curve.getPoints(Math.max(12,Math.min(12000,Math.ceil(points.slice(1).reduce((sum,p,i)=>sum+p.distanceTo(points[i]),0)/3.8))));
    const sampleLength=samples.slice(1).reduce((sum,p,i)=>sum+Math.hypot(p.x-samples[i].x,p.z-samples[i].z),0);
    const roadWidth=Math.max(5,Math.min(24,Number(width)||6)),deckY=5.7+Math.max(0,Math.min(2,Number(layer)||1))*1.35,ramp=Math.min(58,sampleLength*.24);
    const heightAt=d=>deckY*(ramp>1?Math.max(0,Math.min(1,d/ramp,(sampleLength-d)/ramp)):1);
    const group=new THREE.Group();group.userData.__taggedRoadBridge=true;
    const unit=new THREE.BoxGeometry(1,1,1),deckMat=new THREE.MeshLambertMaterial({color:0x555b60}),edgeMat=new THREE.MeshLambertMaterial({color:0xd0d0c9}),pierMat=new THREE.MeshLambertMaterial({color:0x858b8d}),markMat=new THREE.MeshLambertMaterial({color:0xe6c65a});
    const deck=new THREE.InstancedMesh(unit,deckMat,samples.length),edgeA=new THREE.InstancedMesh(unit,edgeMat,samples.length),edgeB=new THREE.InstancedMesh(unit,edgeMat,samples.length),piers=new THREE.InstancedMesh(unit,pierMat,Math.max(2,Math.ceil(sampleLength/28)*2)),marks=new THREE.InstancedMesh(unit,markMat,samples.length);
    const dummy=new THREE.Object3D();let di=0,pi=0,mi=0,walked=0;const bridgeSamples=[{x:samples[0].x,z:samples[0].z,y:0}];
    for(let i=1;i<samples.length;i++){
      const a=samples[i-1],b=samples[i],dx=b.x-a.x,dz=b.z-a.z,len=Math.hypot(dx,dz);if(len<.1)continue;
      const next=walked+len,y0=heightAt(walked),y1=heightAt(next),midY=(y0+y1)/2,yaw=Math.atan2(dx,dz),cx=(a.x+b.x)/2,cz=(a.z+b.z)/2,nx=Math.cos(yaw),nz=-Math.sin(yaw);
      dummy.position.set(cx,midY,cz);dummy.rotation.set(0,yaw,0);dummy.scale.set(roadWidth,.72,len+.16);dummy.updateMatrix();deck.setMatrixAt(di,dummy.matrix);
      dummy.position.set(cx+nx*(roadWidth/2-.18),midY+.72,cz+nz*(roadWidth/2-.18));dummy.scale.set(.16,.9,len+.12);dummy.updateMatrix();edgeA.setMatrixAt(di,dummy.matrix);
      dummy.position.set(cx-nx*(roadWidth/2-.18),midY+.72,cz-nz*(roadWidth/2-.18));dummy.updateMatrix();edgeB.setMatrixAt(di,dummy.matrix);
      if(di%3===0){dummy.position.set(cx,midY+.375,cz);dummy.scale.set(.13,.04,Math.max(.3,len*.62));dummy.updateMatrix();marks.setMatrixAt(mi++,dummy.matrix)}
      walked=next;
      if(Math.floor(walked/28)>Math.floor((walked-len)/28)&&midY>2.5&&pi+2<=piers.count){
        for(const side of [-1,1]){dummy.position.set(cx+nx*side*1.5,midY/2,cz+nz*side*1.5);dummy.rotation.set(0,yaw,0);dummy.scale.set(1.15,midY,1.15);dummy.updateMatrix();piers.setMatrixAt(pi++,dummy.matrix)}
      }
      bridgeSamples.push({x:b.x,z:b.z,y:y1});di++;
    }
    deck.count=edgeA.count=edgeB.count=di;piers.count=pi;marks.count=mi;
    for(const mesh of [deck,edgeA,edgeB,piers,marks]){mesh.instanceMatrix.needsUpdate=true;mesh.castShadow=true;mesh.receiveShadow=true;if(mesh.count)group.add(mesh)}
    if(di){sc.add(group);const mid=bridgeSamples[Math.floor(bridgeSamples.length/2)];structures.push({group,x:mid.x,z:mid.z});if(typeof bridgeRoutes!=="undefined"&&bridgeSamples.length>1)bridgeRoutes.push({samples:bridgeSamples,width:roadWidth+2,kind:"road-bridge"})}
    else{unit.dispose();deckMat.dispose();edgeMat.dispose();pierMat.dispose();markMat.dispose()}
  }

  function buildKushtiaRoadCell(key) {
    if (kushtiaRoadChunksBuilt.has(key)) return;
    kushtiaRoadChunksBuilt.add(key);
    const segments = kushtiaRoadCells.get(key) || [];
    const processedHere = new Set();
    for (const seg of segments) {
      if (!seg.bridge) line([seg.a, seg.b], seg.width, 0.1, seg.width < 3 ? "#9a8a6a" : "#4a4b50", true);

      // Width comes from the map. Narrow roads stay single-lane; wider roads get lane/edge markings.
      const dx = seg.b.x - seg.a.x, dz = seg.b.y - seg.a.y;
      const length = Math.hypot(dx, dz);
      if (!seg.bridge && length > 0.3 && seg.width >= 5.8) {
        const nx = -dz / length, nz = dx / length;
        const laneCount = seg.width >= 10.2 ? 3 : 2;
        const edgeWidth = Math.max(0.08, Math.min(0.16, seg.width * 0.018));
        for (const side of [-1, 1]) {
          const off = side * (seg.width * 0.5 - 0.28);
          const a = new THREE.Vector2(seg.a.x + nx * off, seg.a.y + nz * off);
          const b = new THREE.Vector2(seg.b.x + nx * off, seg.b.y + nz * off);
          line([a, b], edgeWidth, 0.19, "#e7e4d7");
        }
        for (let lane = 1; lane < laneCount; lane++) {
          const off = (lane / laneCount - 0.5) * seg.width;
          const dash = Math.min(8, length * 0.48), gap = Math.min(5, length * 0.28);
          for (let at = 0; at < length - 0.2; at += dash + gap) {
            const end = Math.min(length, at + dash);
            const a = new THREE.Vector2(seg.a.x + dx * at / length + nx * off, seg.a.y + dz * at / length + nz * off);
            const b = new THREE.Vector2(seg.a.x + dx * end / length + nx * off, seg.a.y + dz * end / length + nz * off);
            if (a.distanceTo(b) > 0.2) line([a, b], 0.12, 0.205, "#e6c65a");
          }
        }
      }

      if (!processedHere.has(seg.roadId) && !kushtiaRoadsProcessed.has(seg.roadId)) {
        processedHere.add(seg.roadId);
        kushtiaRoadsProcessed.add(seg.roadId);
        if (seg.bridge) buildTaggedRoadBridge(seg.roadId,seg.width,seg.bridgeLayer);
        else makeRoadBridge(data.r[seg.roadId]);
      }
    }

    const rails = kushtiaRailCells.get(key) || [];
    if (rails.length) {
      const cell=key.split(",").map(Number),targetTile=tile((cell[0]+.5)*S,(cell[1]+.5)*S);
      const group=new THREE.Group();group.userData.__railTrackChunk=true;
      const unit=new THREE.BoxGeometry(1,1,1);
      const ballastMaterial=new THREE.MeshLambertMaterial({color:0x696b68}),sleeperMaterial=new THREE.MeshLambertMaterial({color:0x514032});
      const steelMaterial=new THREE.MeshStandardMaterial({color:0x9ba1a4,metalness:.62,roughness:.38}),viaductMaterial=new THREE.MeshLambertMaterial({color:0x9a9d9d});
      const ballast=new THREE.InstancedMesh(unit,ballastMaterial,rails.length),sleepers=new THREE.InstancedMesh(unit,sleeperMaterial,rails.length);
      const railA=new THREE.InstancedMesh(unit,steelMaterial,rails.length),railB=new THREE.InstancedMesh(unit,steelMaterial,rails.length);
      const decks=new THREE.InstancedMesh(unit,viaductMaterial,rails.length),columns=new THREE.InstancedMesh(unit,viaductMaterial,Math.max(1,rails.length*2));
      const dummy=new THREE.Object3D();let count=0,pierCount=0;
      for(const seg of rails){
        const dx=seg.b.x-seg.a.x,dz=seg.b.y-seg.a.y,len=Math.hypot(dx,dz);if(len<.18)continue;
        const yaw=Math.atan2(dx,dz),cx=(seg.a.x+seg.b.x)/2,cz=(seg.a.y+seg.b.y)/2,nx=Math.cos(yaw),nz=-Math.sin(yaw);
        const trackY=seg.elevated?8.25:.34;
        if(seg.elevated){
          dummy.position.set(cx,7.45,cz);dummy.rotation.set(0,yaw,0);dummy.scale.set(6.2,.82,len+.2);dummy.updateMatrix();decks.setMatrixAt(count,dummy.matrix);
          if(seg.pier){for(const side of [-1,1]){dummy.position.set(cx+nx*1.45,3.72,cz+nz*1.45);dummy.rotation.set(0,yaw,0);dummy.scale.set(1.15,7.35,1.15);dummy.updateMatrix();columns.setMatrixAt(pierCount++,dummy.matrix)}}
        }
        dummy.position.set(cx,seg.elevated?7.91:.06,cz);dummy.rotation.set(0,yaw,0);dummy.scale.set(3.05,.13,len+.18);dummy.updateMatrix();ballast.setMatrixAt(count,dummy.matrix);
        dummy.position.set(cx,seg.elevated?8.08:.19,cz);dummy.scale.set(2.65,.18,Math.min(.34,len+.06));dummy.updateMatrix();sleepers.setMatrixAt(count,dummy.matrix);
        dummy.position.set(cx+nx*.78,trackY,cz+nz*.78);dummy.scale.set(.14,.22,len+.16);dummy.updateMatrix();railA.setMatrixAt(count,dummy.matrix);
        dummy.position.set(cx-nx*.78,trackY,cz-nz*.78);dummy.updateMatrix();railB.setMatrixAt(count,dummy.matrix);
        count++;
      }
      for(const mesh of [ballast,sleepers,railA,railB,decks,columns]){
        mesh.count=mesh===columns?pierCount:count;mesh.instanceMatrix.needsUpdate=true;mesh.castShadow=true;mesh.receiveShadow=true;if(mesh.count)group.add(mesh);
      }
      if(count){sc.add(group);targetTile.objs.push(group)}
      else{unit.dispose();ballastMaterial.dispose();sleeperMaterial.dispose();steelMaterial.dispose();viaductMaterial.dispose()}
    }
  }

  function buildKushtiaBuildingCell(key) {
    if (kushtiaBuildingChunksBuilt.has(key)) return;
    kushtiaBuildingChunksBuilt.add(key);
    const items = kushtiaBuildingCells.get(key) || [];
    addHouseInstanceBatches(key, items);
  }

  function scatterKushtiaTrees(ix, iz) {
    if (kushtiaTreeChunksBuilt.has(ix + "," + iz)) return;
    kushtiaTreeChunksBuilt.add(ix + "," + iz);
    let seed = (Math.imul(ix + 100000, 1664525) ^ Math.imul(iz + 100000, 1013904223) ^ 0x45d9f3b) >>> 0;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const added = [];
    const minDistance = 24;
    for (let attempt = 0; attempt < 90 && added.length < 11; attempt++) {
      const x = (ix + 0.08 + rand() * 0.84) * S;
      const z = (iz + 0.08 + rand() * 0.84) * S;
      if (isWaterPoint(x, z) || blocked(x, z)) continue;
      let clear = true;
      for (let dx = -1; dx <= 1 && clear; dx++) for (let dz = -1; dz <= 1 && clear; dz++) {
        const t = tiles[(ix + dx) + "," + (iz + dz)];
        if (t) for (const q of t.trees) if (Math.hypot(x - q.x, z - q.z) < minDistance) { clear = false; break; }
      }
      if (!clear) continue;
      const item = { x, z, h: 5.3 + rand() * 3.7, r: 2.0 + rand() * 1.4 };
      tile(x, z).trees.push(item);
      added.push(item);
      treeCount++;
    }
    const t = tile((ix + 0.5) * S, (iz + 0.5) * S);
    if (t.trees.length && !t.treeGroup) addTreeInstances(t);
  }

  function ensureKushtiaChunk(ix, iz) {
    const key = ix + "," + iz;
    kushtiaGeneratedChunks.add(key);
    buildKushtiaRoadCell(key);
    buildKushtiaBuildingCell(key);
    scatterKushtiaTrees(ix, iz);
  }

  function unloadKushtiaChunk(key) {
    const t = tiles[key];
    if (t) {
      if (t.m && t.m.parent) t.m.parent.remove(t.m);
      if (t.m && t.m.geometry) t.m.geometry.dispose();
      if (t.treeGroup && t.treeGroup.parent) t.treeGroup.parent.remove(t.treeGroup);
      t.objs.forEach(o => {
        if (o.userData && o.userData.__railTrackChunk) {
          const geometries = new Set(), materials = new Set();
          o.traverse(node => {
            if (node.geometry) geometries.add(node.geometry);
            const list = Array.isArray(node.material) ? node.material : (node.material ? [node.material] : []);
            list.forEach(material => materials.add(material));
          });
          geometries.forEach(geometry => geometry.dispose());
          materials.forEach(material => material.dispose());
        }
        if (o.parent) o.parent.remove(o);
      });
      delete tiles[key];
    }
    kushtiaGeneratedChunks.delete(key);
    kushtiaRoadChunksBuilt.delete(key);
    kushtiaBuildingChunksBuilt.delete(key);
    kushtiaTreeChunksBuilt.delete(key);
  }

  function syncKushtiaChunks(px, pz) {
    if (!data) return;
    const cx = Math.floor(px / S), cz = Math.floor(pz / S);
    const active = new Set();
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      const ix = cx + dx, iz = cz + dz, key = ix + "," + iz;
      active.add(key);
      buildKushtiaRoadCell(key);
    }
    // Roads are built first so footprint filtering and collision indexing see the correct street edges.
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      buildKushtiaBuildingCell((cx + dx) + "," + (cz + dz));
    }
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      scatterKushtiaTrees(cx + dx, cz + dz);
      kushtiaGeneratedChunks.add((cx + dx) + "," + (cz + dz));
    }
    for (const key of Array.from(kushtiaGeneratedChunks)) {
      if (active.has(key)) continue;
      const parts = key.split(",").map(Number);
      if (Math.abs(parts[0] - cx) > 4 || Math.abs(parts[1] - cz) > 4) unloadKushtiaChunk(key);
    }
  }

  function buildRealMap() {
    // Keep all mapped water, roads and railways. Buildings are streamed as textured GLB instances only.
    data.w.forEach(raw => flat(pts(raw), 0.05, currentMap === "dhaka-west" || currentMap === "lalbagh" ? "#557985" : "#3b8fc0"));
    data.l.forEach(raw => line(pts(raw), 8, 0.04, "#3b8fc0"));
    buildKushtiaIndexes();

    // Do not build around local coordinate (0,0): each district has its own
    // projected coordinate space. update() streams only the cells around the
    // player's actual spawn point, preventing stray buildings/trees elsewhere.
    if (currentMap === "dhaka-west" || currentMap === "lalbagh") addDhakaStreetDetails();
    ghatCount = addRiverAccess();
  }

  build = function() {
    return buildRealMap();
  };


  let activeMapBounds = null;
  function calculateActiveMapBounds() {
    const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    const include = (raw, start) => {
      for (let i = start; i < raw.length - 1; i += 2) {
        const x = Number(raw[i]), z = Number(raw[i + 1]);
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        bounds.minX = Math.min(bounds.minX, x);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.minZ = Math.min(bounds.minZ, z);
        bounds.maxZ = Math.max(bounds.maxZ, z);
      }
    };
    (data.r || []).forEach(a => include(a, 1));
    (data.b || []).forEach(a => include(a, 1));
    (data.w || []).forEach(a => include(a, 0));
    (data.l || []).forEach(a => include(a, 0));
    (data.t || []).forEach(a => include(a, 0));
    if (!Number.isFinite(bounds.minX)) return null;
    const pad = currentMap === "kushtia" ? 260 : 120;
    bounds.minX -= pad; bounds.maxX += pad;
    bounds.minZ -= pad; bounds.maxZ += pad;
    return bounds;
  }

  function mappedStationRecords() {
    const source = data && (data.stations || data.railway_stations || data.station_points);
    if (!Array.isArray(source)) return [];
    return source.map((item, index) => {
      if (Array.isArray(item)) {
        return { x: Number(item[0]), z: Number(item[1]), name: String(item[2] || "রেলওয়ে স্টেশন"), id: index };
      }
      const tags=item&&item.tags&&typeof item.tags==="object"?item.tags:{};
      const name=String(item&&(item.name||item.label)||"রেলওয়ে স্টেশন");
      const mode=tags.station==="subway"||tags.subway==="yes"||tags.railway==="subway"||/metro|mrt/i.test(name)?"metro":"rail";
      return {x:Number(item&&item.x),z:Number(item&&(item.z!==undefined?item.z:item.y)),name,tags,mode,id:index};
    }).filter(item => Number.isFinite(item.x) && Number.isFinite(item.z));
  }

  function stationRailPlacement(x,z,mode) {
    let best=Infinity,placement=null;
    const metas=data.featureMeta&&Array.isArray(data.featureMeta.railways)?data.featureMeta.railways:[];
    const compatible=[];
    for(let id=0;id<(data.t||[]).length;id++){
      const meta=metas[id]||{},type=String(meta.railwayType||"").toLowerCase();
      const isMetro=meta.mode==="metro"||["subway","light_rail","monorail","tram"].includes(type);
      if((mode==="metro"&&isMetro)||(mode!=="metro"&&!isMetro))compatible.push(data.t[id]);
    }
    if(metas.length&&!compatible.length)return null;
    const candidates=compatible.length?compatible:(data.t||[]);
    for(const raw of candidates){
      const p=pts(raw);
      for(let i=1;i<p.length;i++){
        const a=p[i-1],b=p[i],dx=b.x-a.x,dz=b.y-a.y,den=dx*dx+dz*dz||1;
        const f=Math.max(0,Math.min(1,((x-a.x)*dx+(z-a.y)*dz)/den)),px=a.x+dx*f,pz=a.y+dz*f,distance=Math.hypot(x-px,z-pz);
        if(distance<best){best=distance;placement={x:px,z:pz,heading:Math.atan2(dx,dz),distance}}
      }
    }
    return best<=450?placement:null;
  }

  function renderMappedStations() {
    const records = mappedStationRecords();
    let rendered = 0;
    for (const record of records) {
      const placement = stationRailPlacement(record.x, record.z, record.mode);
      if (!placement) continue;
      const group = new THREE.Group();
      const material = color => new THREE.MeshLambertMaterial({ color });
      const makeBox = (x, y, z, w, h, d, tint) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material(tint));
        mesh.position.set(x, y, z);
        group.add(mesh);
        return mesh;
      };
      const baseY=record.mode==="metro"?8.15:0;
      makeBox(5.4,baseY+.35,0,6.8,.7,50,0xb8b8ad);
      makeBox(5.4,baseY+.72,0,6.9,.16,50.5,0x777b7d);
      makeBox(13.2,baseY+2.4,1,12.5,4.8,15,0xe2d9c7);
      makeBox(13.2,baseY+4.95,1,13.3,.55,16,0x8e382c);
      for(const z of [-20,-10,0,10,20])makeBox(5.4,baseY+3.1,z,.28,5.3,.28,0x6d5a42);
      makeBox(5.4,baseY+5.8,0,8.4,.32,51,0x9b3029);
      makeBox(5.4,baseY+6.05,-25,3,.75,.2,0xf2e8d5);
      if(record.mode==="metro")for(const z of [-18,-6,6,18]){makeBox(0,4,z,1.3,8.1,1.3,0x858b8d);makeBox(10.8,4,z,1.3,8.1,1.3,0x858b8d);}
      const signCanvas = document.createElement("canvas");
      signCanvas.width = 640; signCanvas.height = 128;
      const signContext = signCanvas.getContext("2d");
      signContext.fillStyle = "#0b5d46"; signContext.fillRect(0, 0, 640, 128);
      signContext.strokeStyle = "#e8cc72"; signContext.lineWidth = 9; signContext.strokeRect(5, 5, 630, 118);
      signContext.fillStyle = "#fff"; signContext.font = "bold 52px sans-serif";
      signContext.textAlign = "center"; signContext.textBaseline = "middle";
      signContext.fillText(record.name, 320, 64, 600);
      const signTexture = new THREE.CanvasTexture(signCanvas);
      const nameSign = new THREE.Mesh(new THREE.PlaneGeometry(10.5, 2.1), new THREE.MeshBasicMaterial({ map: signTexture, side: THREE.DoubleSide }));
      nameSign.position.set(13.2, baseY+6.15, -7.0);
      nameSign.rotation.y = Math.PI / 2;
      group.add(nameSign);
      group.position.set(placement.x, 0, placement.z);
      group.rotation.y = placement.heading;
      sc.add(group);
      structures.push({ group, x: record.x, z: record.z });
      rendered++;
    }
    return rendered;
  }

  function renderFuelStations() {
    const pois=data&&data.featureMeta&&Array.isArray(data.featureMeta.pois)?data.featureMeta.pois:[];
    const fuel=pois.filter(item=>item&&(item.poiType==="fuel"||(item.tags&&item.tags.amenity==="fuel"))&&Number.isFinite(Number(item.x))&&Number.isFinite(Number(item.z)));
    let rendered=0;
    for(const item of fuel.slice(0,240)){
      const x=Number(item.x),z=Number(item.z);if(isWaterPoint(x,z))continue;
      let heading=0,bestRoad=Infinity;
      for(const raw of data.r||[]){const p=pts(raw,1);for(let i=1;i<p.length;i++){
        const a=p[i-1],b=p[i],dx=b.x-a.x,dz=b.y-a.y,den=dx*dx+dz*dz||1;
        const t=Math.max(0,Math.min(1,((x-a.x)*dx+(z-a.y)*dz)/den)),px=a.x+dx*t,pz=a.y+dz*t,d=Math.hypot(x-px,z-pz);
        if(d<bestRoad){bestRoad=d;heading=Math.atan2(dx,dz)}
      }}
      const group=new THREE.Group(),mat=c=>new THREE.MeshLambertMaterial({color:c});
      const roof=mat(0xe7e7e0),red=mat(0xb72d2d),white=mat(0xf1eee6),dark=mat(0x39434a),glass=mat(0x76a5b3);
      const box=(w,h,d,px,py,pz,m)=>{const o=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),m);o.position.set(px,py,pz);o.castShadow=true;o.receiveShadow=true;group.add(o)};
      box(24,.18,19,0,.1,0,white);box(19,.55,13,0,5.4,0,roof);box(19,.2,13,0,5.78,0,red);
      for(const px of [-8,8])for(const pz of [-5,5])box(.48,5.2,.48,px,2.8,pz,white);
      for(const px of [-5,0,5]){box(.72,1.55,.7,px,1,0,red);box(.58,.48,.11,px,1.25,.38,glass);box(.3,.42,.12,px,1.25,.46,dark);box(.08,.75,.08,px+.46,.95,.22,dark)}
      box(8,3.2,5,0,1.7,-10,dark);box(7.5,2.3,.12,0,2,-7.43,glass);box(5,.7,.15,0,3.55,-7.42,red);
      group.position.set(x,0,z);group.rotation.y=heading;sc.add(group);structures.push({group,x,z});rendered++;
    }
    return rendered;
  }

  const baseLoad = load;
  load = async function(name) {
    for (const mesh of terrainChunks.values()) {
      if (mesh.parent) mesh.parent.remove(mesh);
      mesh.geometry.dispose();
    }
    terrainChunks.clear();
    waterMeshes.length = 0;
    skyMesh = null;
    activeMapBounds = null;
    houseChunksBuilt = new Set();
    HOUSE_SOURCE_MESHES.clear();
    await baseLoad(name);
    if (!ready || !sc || !me) return;
    activeMapBounds = calculateActiveMapBounds();
    const stationCount = renderMappedStations();
    const fuelCount = renderFuelStations();
    terrainSeed = ((data.b.length * 8191) ^ (data.r.length * 131) ^ 0x51f15e) | 0;
    skyMesh = createSky();
    syncTerrainChunks(me.position.x, me.position.z);
    if (window.__banglaMapEngineStatus) window.__banglaMapEngineStatus("Perlin + Splat, Spline Roads, IK, Water Shader, Poisson Scatter, Wind, Volumetric Sky, Atmosphere, Chunk Streaming");
    if (typeof showMapLoading === "function") {
      showMapLoading(100, stationCount || fuelCount ? `স্টেশন ${stationCount} • ফুয়েল স্টেশন ${fuelCount} প্রস্তুত` : "ম্যাপ প্রস্তুত");
      setTimeout(() => hideMapLoading(), 520);
    }
    if (typeof updateMapMessage === "function") updateMapMessage(stationCount);
  };

  window.BanglaWorldStream = {
    mapTiles: streamMapTiles,
    update: function(dt, player) {
      const time = typeof T === "number" ? T : 0;
      waterMaterial.uniforms.uTime.value = time;
      windMaterials.forEach(material => {
        const shader = material.userData.__windShader;
        if (shader && shader.uniforms.uWindTime) shader.uniforms.uWindTime.value = time;
      });
      if (skyMesh) {
        skyMesh.position.copy(cam.position);
        skyMesh.material.uniforms.uTime.value = time;
      }
      if (player) syncKushtiaChunks(player.x, player.z);
      if (player) syncTerrainChunks(player.x, player.z);
    },
    canMove: function(x, z) {
      if (!activeMapBounds) return true;
      const b = activeMapBounds;
      const ok = x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
      if (!ok && typeof showMapLock === "function") showMapLock();
      return ok;
    },
    stats: function() {
      return {
        waterMeshes: waterMeshes.length,
        terrainChunks: terrainChunks.size,
        windMaterials: windMaterials.length,
        ikLegs: ikLegs.length,
        stationCount: mappedStationRecords().length, fuelStationCount: data && data.featureMeta && Array.isArray(data.featureMeta.pois) ? data.featureMeta.pois.filter(p=>p.poiType==='fuel').length : 0
      };
    }
  };
}
