// Three.js rendering layer for the C#/WASM racing engine (wasm-racer).
// Car models: CC0 rally cars (kayquer/rally-cars-low-poly-3d-models).
// Trees: Poly Haven scan models (fir_tree_01, tree_small_02), decimated to
// ~100-150k tris with textures; procedural blobs as load-failure fallback.
// Skybox + textures: CC0 (Poly Haven sky.hdr + grass/asphalt textures).

(function () {
  let renderer3 = null, scene = null, camera = null, composer = null;
  let ready = false;
  let trackPending = null;   // track CSV received before scene/templates exist
  const cars = [];
  const templates = {};      // loaded nature model templates by name
  let templatesLoaded = 0;
  const NATURE = ["fir_tree", "small_tree", "rock", "rock_large",
                  "grass_tuft_green", "sandstone"];
  const CAR_FILES = ["player_coupe.glb", "ai1_convertible.glb", "ai2_convertible.glb", "ai3_hatchback.glb"];
  const CAR_COLORS = [0xd01f1f, 0x2456d0, 0x1f8c40, 0xd0a818,
                      0x8c33b4, 0x1a999f, 0xe6731a, 0x9aa0a8];
  const CAR_SCALE = new THREE.Vector3(1.8, 1.8, 1.8);

  function parse(csv) { return Float32Array.from(csv.split(",").map(Number)); }

  // ---------- boot ----------
  function boot() {
    const canvas = document.getElementById("game-canvas");
    if (!canvas) { setTimeout(boot, 100); return; }

    renderer3 = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
    renderer3.setSize(1280, 720);
    renderer3.shadowMap.enabled = true;
    renderer3.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer3.toneMapping = THREE.ACESFilmicToneMapping;
    renderer3.toneMappingExposure = 0.95;
    renderer3.outputEncoding = THREE.sRGBEncoding;

    scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xdce8f2, 1200, 3600);

    camera = new THREE.PerspectiveCamera(60, 1280 / 720, 1, 6000);

    // Subtle bloom for sun glints and lamp highlights.
    if (THREE.EffectComposer) {
      composer = new THREE.EffectComposer(renderer3);
      composer.addPass(new THREE.RenderPass(scene, camera));
      composer.addPass(new THREE.UnrealBloomPass(
        new THREE.Vector2(1280, 720), 0.22, 0.5, 0.85));
    }

    // Real skybox (CC0 HDR equirectangular from Poly Haven)
    new THREE.RGBELoader().load("textures/sky.hdr", function (tex) {
      tex.mapping = THREE.EquirectangularReflectionMapping;
      scene.background = tex;
      scene.environment = tex; // soft ambient reflections on all PBR materials
    }, undefined, function () {
      // Fallback: gradient sky dome if the HDR fails to load
      const skyGeo = new THREE.SphereGeometry(4800, 24, 16);
      const skyMat = new THREE.ShaderMaterial({
        side: THREE.BackSide, depthWrite: false,
        vertexShader: "varying vec3 vP; void main() { vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
        fragmentShader: "varying vec3 vP; void main() { float h = normalize(vP).y * 0.5 + 0.5;" +
          " vec3 top = vec3(0.24,0.46,0.86); vec3 mid = vec3(0.55,0.74,0.92); vec3 hor = vec3(0.86,0.90,0.94);" +
          " vec3 col = h > 0.62 ? mix(mid, top, (h-0.62)/0.38) : mix(hor, mid, h/0.62);" +
          " gl_FragColor = vec4(col, 1.0); }"
      });
      scene.add(new THREE.Mesh(skyGeo, skyMat));
    });

    // Lights
    const hemi = new THREE.HemisphereLight(0xcfe8ff, 0x35562a, 0.65);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffdca8, 1.15);
    sun.position.set(520, 300, 240);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    // Tight shadow frustum that follows the camera (see setCamera): real
    // games get most of their grounded look from crisp nearby shadows, and
    // a fixed 1 km frustum spreads 2048 texels so thin they blur away.
    sun.shadow.camera.left = -300; sun.shadow.camera.right = 300;
    sun.shadow.camera.top = 300; sun.shadow.camera.bottom = -300;
    sun.shadow.camera.near = 1; sun.shadow.camera.far = 1500;
    sun.shadow.bias = -0.0004;
    scene.add(sun);
    scene.add(sun.target);
    window.__sun = sun;

    loadCars();
    loadNatureTemplates();
    buildMenu();
    // debug hook for headless tests: window.__r3.{scene,camera,templates,...}
    window.__r3 = {
      scene: scene, camera: camera, renderer: renderer3, templates: templates,
      isReady: function () { return ready; }
    };
    requestAnimationFrame(frame);
  }

  // ---------- cars ----------
  const CAR_COUNT = 8; // matches Engine.CarCount; models cycle over the 4 GLBs
  function loadCars() {
    const loader = new THREE.GLTFLoader();
    for (let i = 0; i < CAR_COUNT; i++) {
      const file = CAR_FILES[i % CAR_FILES.length];
      loader.load("models/cars/" + file, function (gltf) {
        const g = gltf.scene;
        g.traverse(function (o) { if (o.isMesh) { o.castShadow = true; } });
        if (i > 0) tintAICar(g); // rivals get a random livery
        addCar(i, g);
      }, undefined, function () {
        addCar(i, fallbackCar(i > 0
          ? new THREE.Color().setHSL(Math.random(), 0.72, 0.48).getHex()
          : CAR_COLORS[i])); // model failed: procedural car
      });
    }
  }

  function addCar(i, group) {
    cars[i] = group;
    group.matrixAutoUpdate = false;
    attachBrakeLights(group);
    scene.add(group);
  }

  // Brake lights: the car models already have tail-light meshes — find
  // them (by material name, or red material at the rear) and illuminate
  // them when the car decelerates. Decel is detected from position
  // deltas in smoothCars; the engine doesn't stream a brake flag.
  function attachBrakeLights(group) {
    const lights = [];
    group.traverse(function (o) {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach(function (m) {
        if (!m || lights.indexOf(m) >= 0) return;
        const nm = (m.name || "").toLowerCase();
        let isBrake = /brake|tail|rear|stop/.test(nm);
        if (!isBrake && m.color) {
          const red = m.color.r > 0.35 &&
                      m.color.r > m.color.g * 1.8 &&
                      m.color.r > m.color.b * 1.8;
          const rear = o.position.z < -1.2;
          isBrake = red && rear;
        }
        if (isBrake) lights.push(m);
      });
    });
    if (lights.length) group.userData.brakeMats = lights;
  }
  const BRAKE_ON = new THREE.Color(0xff2a1a);
  const BRAKE_OFF = new THREE.Color(0x4a0808);

  // Give an AI car a random bright livery: recolour body-like materials,
  // keeping dark trim (tyres, glass, lights) untouched.
  function tintAICar(g) {
    const col = new THREE.Color().setHSL(Math.random(), 0.72, 0.48);
    const apply = function (m) {
      if (!m || !m.color) return m;
      const nm = (m.name || "").toLowerCase();
      if (/wheel|tire|tyre|glass|light|lamp|chrome|rim|black/.test(nm)) return m;
      const lum = m.color.r * 0.3 + m.color.g * 0.59 + m.color.b * 0.11;
      if (lum < 0.10) return m; // dark trim stays dark
      const c2 = m.clone();
      c2.color.copy(col);
      return c2;
    };
    g.traverse(function (o) {
      if (!o.isMesh || !o.material) return;
      o.material = Array.isArray(o.material)
        ? o.material.map(apply) : apply(o.material);
    });
  }

  function fallbackCar(color) {
    const g = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: color, roughness: 0.5, metalness: 0.2 });
    const glass = new THREE.MeshStandardMaterial({ color: 0x182238, roughness: 0.1, metalness: 0.6 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x101012, roughness: 0.9 });
    const lampY = new THREE.MeshStandardMaterial({ color: 0xffe0a0 });
    const lampR = new THREE.MeshStandardMaterial({ color: 0xff2020 });
    function box(w, h, l, x, y, z, m) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, l), m);
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      g.add(mesh);
    }
    box(2.0, 0.5, 4.2, 0, 0.4, 0, mat);
    box(1.56, 0.42, 1.7, 0, 0.86, -0.25, glass);
    box(1.8, 0.12, 0.32, 0, 0.78, -1.95, mat);
    box(0.32, 0.2, 0.12, -0.55, 0.38, 2.05, lampY);
    box(0.32, 0.2, 0.12, 0.55, 0.38, 2.05, lampY);
    box(0.32, 0.2, 0.12, -0.55, 0.38, -2.05, lampR);
    box(0.32, 0.2, 0.12, 0.55, 0.38, -2.05, lampR);
    [[-0.95, 1.35], [0.95, 1.35], [-0.95, -1.35], [0.95, -1.35]].forEach(function (p) {
      const w = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.34, 14), dark);
      w.rotation.z = Math.PI / 2;
      w.position.set(p[0], 0.42, p[1]);
      w.castShadow = true;
      g.add(w);
    });
    return g;
  }

  // ---------- nature model templates ----------
  function loadNatureTemplates() {
    const loader = new THREE.GLTFLoader();
    NATURE.forEach(function (name) {
      loader.load("models/nature/" + name + ".glb", function (gltf) {
        templates[name] = gltf.scene;
        if (name === "small_tree") {
          // Its foliage texture is pale grey-brown and reads as bare sticks
          // on real GPUs; push it toward living green at load.
          gltf.scene.traverse(function (o) {
            if (o.isMesh && o.material && o.material.map)
              o.material.map = tintTex(o.material.map, 0.62, 1.18, 0.52);
          });
        }
        templates[name].traverse(function (o) { if (o.isMesh) { o.castShadow = true; } });
        templatesLoaded++;
        maybeBuild();
      }, undefined, function () {
        templates[name] = null; // leave a hole; scenery falls back to procedural
        templatesLoaded++;
        maybeBuild();
      });
    });
  }

  // ---------- mesh builders ----------
  // `y` is a number (flat quad) or a Float32Array of 6 per-quad heights
  // matching the corner order used below. `colors` (optional) is 3 floats per
  // quad for per-quad tinting (kerb grime / wear).
  function quadMesh(quads, y, receive, material, uvScale, colors) {
    const perQuad = typeof y !== "number";
    const pos = new Float32Array(quads.length * 18);
    const uv = uvScale ? new Float32Array(quads.length * 12) : null;
    const col = colors ? new Float32Array(quads.length * 18) : null;
    let p = 0, u = 0, c = 0;
    quads.forEach(function (q, qi) {
      const corners = [q[0], q[1], q[2], q[3], q[4], q[5], q[0], q[1], q[4], q[5], q[6], q[7]];
      const ys = perQuad ? y.subarray(qi * 6, qi * 6 + 6) : null;
      for (let k = 0; k < 6; k++) {
        pos[p++] = corners[k * 2];
        pos[p++] = ys ? ys[k] : y;
        pos[p++] = corners[k * 2 + 1];
        if (uv) { uv[u++] = corners[k * 2] / uvScale; uv[u++] = corners[k * 2 + 1] / uvScale; }
        if (col) {
          col[c++] = colors[qi * 3];
          col[c++] = colors[qi * 3 + 1];
          col[c++] = colors[qi * 3 + 2];
        }
      }
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    if (uv) geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    if (col) geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, material);
    mesh.receiveShadow = receive;
    return mesh;
  }

  function bandMesh(tx, tz, nx, nz, i0, count, inner, outer, yArr, receive, material, uvScale) {
    const n = tx.length;
    const quads = [];
    const ys = new Float32Array(count * 6);
    for (let k = 0; k < count; k++) {
      const i = (i0 + k) % n, j = (i + 1) % n;
      quads.push([
        tx[i] + nx[i] * inner, tz[i] + nz[i] * inner,
        tx[i] + nx[i] * outer, tz[i] + nz[i] * outer,
        tx[j] + nx[j] * outer, tz[j] + nz[j] * outer,
        tx[j] + nx[j] * inner, tz[j] + nz[j] * inner]);
      const yi = yArr[i], yj = yArr[j];
      ys[k * 6 + 0] = yi; ys[k * 6 + 1] = yi; ys[k * 6 + 2] = yj;
      ys[k * 6 + 3] = yi; ys[k * 6 + 4] = yj; ys[k * 6 + 5] = yj;
    }
    return quadMesh(quads, ys, receive, material, uvScale);
  }

  // Sobel height-to-normal conversion of a loaded image into a tiling
  // DataTexture (cheap stand-in for an authored normal map).
  function normalTextureFrom(img, size) {
    try {
      const cv = document.createElement("canvas");
      cv.width = cv.height = size;
      const g = cv.getContext("2d");
      g.drawImage(img, 0, 0, size, size);
      const d = g.getImageData(0, 0, size, size).data;
      const hts = new Float32Array(size * size);
      for (let i = 0; i < size * size; i++) {
        hts[i] = (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 765;
      }
      const at = function (x, y) {
        return hts[((y + size) % size) * size + ((x + size) % size)];
      };
      const out = new Uint8Array(size * size * 4);
      const s = 2.0;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1)
                    - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1)) * s;
          const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1)
                    - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1)) * s;
          const inv = 1 / Math.sqrt(dx * dx + dy * dy + 1);
          const o = (y * size + x) * 4;
          out[o] = (-dx * inv * 0.5 + 0.5) * 255;
          out[o + 1] = (-dy * inv * 0.5 + 0.5) * 255;
          out[o + 2] = (inv * 0.5 + 0.5) * 255;
          out[o + 3] = 255;
        }
      }
      const tex = new THREE.DataTexture(out, size, size, THREE.RGBAFormat);
      tex.needsUpdate = true;
      return tex;
    } catch (e) { return null; }
  }

  function maybeBuild() {
    if (!scene || !trackPending || templatesLoaded < NATURE.length) return;
    buildScenery(trackPending);
    trackPending = null;
    ready = true;
  }

  window.initTrack = function (csv) {
    if (!scene) { trackPending = csv; return; }
    trackPending = csv;
    maybeBuild();
  };

  // ---------- C# interop ----------
  const ASSEMBLY = "wasm-racer";
  function toDotNet(method) {
    if (!window.DotNet) return Promise.resolve();
    const args = Array.prototype.slice.call(arguments, 1);
    return window.DotNet.invokeMethodAsync(ASSEMBLY, method, ...args);
  }

  // ---------- frame loop ----------
  // Drives the simulation: the C# engine only advances when Step() is called.
  // Steps are serialized so a slow frame can't stack overlapping invocations.
  let stepping = false;
  let raceStarted = false; // menu gate: the sim only advances after START
  let lastFrameT = performance.now();
  function frame() {
    requestAnimationFrame(frame);
    const nowT = performance.now();
    const rdt = Math.min(0.1, (nowT - lastFrameT) / 1000);
    lastFrameT = nowT;
    if (renderer3 && scene && camera) {
      if (ready && raceStarted && !stepping) {
        stepping = true;
        toDotNet("Step", performance.now()).then(
          function () { stepping = false; },
          function () { stepping = false; });
      }
      // Engine state arrives at the interop rate, slower than the render
      // rate: ease cars/camera toward the latest engine state every frame so
      // motion is continuous instead of hold-then-jump.
      smoothCars(rdt);
      smoothCam(rdt);
      lastRdt = rdt;
      updateRivalAudio();
      updateChevrons();
      if (composer) composer.render();
      else renderer3.render(scene, camera);
    }
  }

  // ---------- keyboard input ----------
  const KEYMAP = { ArrowUp: 1, KeyW: 1, ArrowDown: 1, KeyS: 1, Space: 1,
                   ArrowLeft: 1, KeyA: 1, ArrowRight: 1, KeyD: 1 };
  let leftHeld = false, rightHeld = false;
  window.addEventListener("keydown", function (e) {
    if (!KEYMAP[e.code]) return;
    e.preventDefault();
    if (e.code === "ArrowLeft" || e.code === "KeyA") leftHeld = true;
    if (e.code === "ArrowRight" || e.code === "KeyD") rightHeld = true;
    toDotNet("OnInput", e.code, true);
  });
  window.addEventListener("keyup", function (e) {
    if (!KEYMAP[e.code]) return;
    e.preventDefault();
    if (e.code === "ArrowLeft" || e.code === "KeyA") leftHeld = false;
    if (e.code === "ArrowRight" || e.code === "KeyD") rightHeld = false;
    toDotNet("OnInput", e.code, false);
  });

  // ---------- per-frame state from the engine ----------
  const camEyeT = [0, 0, 0], camLookT = [0, 0, 0];
  const camEyeS = [0, 0, 0], camLookS = [0, 0, 0];
  let camInit = false;
  window.setCamera = function (eyeCsv, targetCsv) {
    const e = parse(eyeCsv), t = parse(targetCsv);
    camEyeT[0] = e[0]; camEyeT[1] = e[1]; camEyeT[2] = e[2];
    camLookT[0] = t[0]; camLookT[1] = t[1]; camLookT[2] = t[2];
  };
  function smoothCam(rdt) {
    if (!camEyeT[0] && !camEyeT[1] && !camEyeT[2]) return;
    const f = camInit ? Math.min(1, 25 * rdt) : 1;
    camInit = true;
    for (let k = 0; k < 3; k++) {
      camEyeS[k] += (camEyeT[k] - camEyeS[k]) * f;
      camLookS[k] += (camLookT[k] - camLookS[k]) * f;
    }
    camera.position.set(camEyeS[0], camEyeS[1], camEyeS[2]);
    camera.lookAt(camLookS[0], camLookS[1], camLookS[2]);
    // Speed-reactive FOV: widening the view as speed builds makes the
    // world rush past — the cheap, standard way to sell velocity.
    const spd = Math.min(1, playerMs / 80);
    const wantFov = 60 + 16 * spd * spd;
    if (Math.abs(camera.fov - wantFov) > 0.05) {
      camera.fov += (wantFov - camera.fov) * Math.min(1, 4 * rdt);
      camera.updateProjectionMatrix();
    }
    const sun = window.__sun;
    if (sun) {
      sun.position.set(camEyeS[0] + 520, 300, camEyeS[2] + 240);
      sun.target.position.set(camEyeS[0], 0, camEyeS[2]);
    }
  }

  const carTgt = new Array(CAR_COUNT).fill(null);
  const carCur = new Array(CAR_COUNT).fill(null);
  window.setCars = function (csv) {
    const m = parse(csv); // CAR_COUNT cars x 16 column-major floats
    for (let i = 0; i < CAR_COUNT; i++) {
      if (i * 16 + 16 > m.length) continue;
      if (!carTgt[i]) carTgt[i] = new Float32Array(16);
      for (let k = 0; k < 16; k++) carTgt[i][k] = m[i * 16 + k];
    }
  };
  const carPrevV = new Float32Array(CAR_COUNT);
  function smoothCars(rdt) {
    const f = Math.min(1, 25 * rdt);
    for (let i = 0; i < cars.length; i++) {
      const g = cars[i];
      if (!g || !carTgt[i]) continue;
      if (!carCur[i]) { carCur[i] = new Float32Array(16); carCur[i].set(carTgt[i]); }
      const px = carCur[i][12], pz = carCur[i][14];
      for (let k = 0; k < 16; k++) carCur[i][k] += (carTgt[i][k] - carCur[i][k]) * f;
      // Brake-light detection: deceleration beyond ~6 m/s² lights them.
      const v = Math.hypot(carCur[i][12] - px, carCur[i][14] - pz) / Math.max(0.004, rdt);
      const decel = (carPrevV[i] - v) / Math.max(0.004, rdt);
      carPrevV[i] = v;
      if (g.userData.brakeMats) {
        const on = decel > 6 && v > 2;
        g.userData.brakeMats.forEach(function (m) {
          if (m.emissive) {
            m.emissive.setRGB(on ? 1 : 0, on ? 0.12 : 0, on ? 0.06 : 0);
          } else if (m.color) {
            m.color.lerp(on ? BRAKE_ON : BRAKE_OFF, 0.35);
          }
        });
      }
      g.matrix.fromArray(carCur[i]);
      g.matrix.scale(CAR_SCALE); // cars read small next to a 26 m road
      g.matrixWorldNeedsUpdate = true; // matrixAutoUpdate is off
    }
  }

  function el(id) { return document.getElementById(id); }

  // ---------- start menu / result overlay ----------
  const CAR_NAMES = ["STRATA GT", "VELOCE SPYDER", "TURBO CABRIO", "KLOOFEN HATCH"];
  const CAR_SWATCH = ["#d01f1f", "#2456d0", "#1f8c40", "#d0a818"];
  // Performance profiles drawn as bar graphs on each car card. Keep in
  // sync with ModelTop/ModelAcc/ModelHand in Engine.cs.
  const CAR_STATS = [
    { top: 82, acc: 16, hnd: 1.02 },  // STRATA GT: top-speed specialist
    { top: 73, acc: 24, hnd: 1.14 },  // VELOCE SPYDER: accel specialist
    { top: 78, acc: 19.5, hnd: 1.08 }, // TURBO CABRIO: balanced
    { top: 70, acc: 22, hnd: 1.26 },  // KLOOFEN HATCH: agile, low top end
  ];
  function statBar(label, frac, col) {
    const w = Math.round(Math.max(0.05, Math.min(1, frac)) * 100);
    return '<div style="display:flex;align-items:center;gap:6px;">'
      + '<span style="width:28px;font-size:9px;letter-spacing:.5px;color:#9fb0c0;font-weight:800;">' + label + '</span>'
      + '<span style="flex:1;height:5px;border-radius:3px;background:rgba(255,255,255,0.14);position:relative;">'
      + '<span style="position:absolute;left:0;top:0;bottom:0;width:' + w + '%;border-radius:3px;background:' + col + ';"></span>'
      + '</span></div>';
  }
  let chosenCar = 0;

  // Small live 3D preview per car card; the selected card's car rotates.
  const previews = [];
  let menuRaf = null;
  let previewSel = 0;
  function makePreview(cv, i) {
    const r = new THREE.WebGLRenderer({ canvas: cv, alpha: true, antialias: true });
    r.setSize(cv.width, cv.height, false);
    r.outputEncoding = THREE.sRGBEncoding;
    const sc = new THREE.Scene();
    sc.add(new THREE.HemisphereLight(0xcfe8ff, 0x35562a, 1.0));
    const dl = new THREE.DirectionalLight(0xffe8c8, 1.6);
    dl.position.set(2, 3, 2);
    sc.add(dl);
    const cam = new THREE.PerspectiveCamera(35, cv.width / cv.height, 0.1, 100);
    cam.position.set(0, 1.0, 4.6);
    cam.lookAt(0, 0.7, 0);
    const p = { r: r, sc: sc, cam: cam, grp: null };
    previews.push(p);
    new THREE.GLTFLoader().load("models/cars/" + CAR_FILES[i % CAR_FILES.length],
      function (gltf) {
        const g = gltf.scene;
        const box = new THREE.Box3().setFromObject(g);
        const size = box.getSize(new THREE.Vector3());
        g.scale.setScalar(3.4 / Math.max(size.x, size.y, size.z));
        g.updateMatrixWorld(true);
        const b2 = new THREE.Box3().setFromObject(g);
        g.position.x -= (b2.min.x + b2.max.x) / 2;
        g.position.z -= (b2.min.z + b2.max.z) / 2;
        g.position.y -= b2.min.y;
        p.grp = g;
        sc.add(g);
      });
  }
  function tickPreviews() {
    menuRaf = requestAnimationFrame(tickPreviews);
    previews.forEach(function (p, i) {
      if (p.grp && i === previewSel) p.grp.rotation.y += 0.025;
      p.r.render(p.sc, p.cam);
    });
  }

  function buildMenu() {
    const wrap = el("menu-cars");
    if (!wrap) return;
    CAR_NAMES.forEach(function (name, i) {
      const b = document.createElement("button");
      b.style.cssText = "width:176px; padding:10px 10px 12px; border-radius:12px; cursor:pointer;" +
        "border:2px solid rgba(255,255,255,0.25); background:rgba(255,255,255,0.06); color:#fff;" +
        "font-family:system-ui, sans-serif; text-align:center;";
      b.innerHTML = '<canvas width="176" height="110" style="display:block; margin:0 auto 8px;' +
        ' border-radius:8px; background:rgba(255,255,255,0.05);"></canvas>' +
        '<div style="height:5px; border-radius:3px; background:' + CAR_SWATCH[i] +
        '; margin-bottom:8px;"></div><div style="font-weight:800; font-size:14px;">' + name +
        '</div><div style="font-size:11px; color:#9fb0c0; margin-top:4px;">' +
        ["GT coupe", "open spyder", "cabrio", "hot hatch"][i] + "</div>" +
        '<div style="display:flex;flex-direction:column;gap:4px;margin-top:8px;text-align:left;">'
        + statBar("TOP", (CAR_STATS[i].top - 66) / 16, "#7fd0ff")
        + statBar("ACC", (CAR_STATS[i].acc - 12) / 13, "#ffb454")
        + statBar("HND", (CAR_STATS[i].hnd - 0.8) / 0.45, "#7dff9e")
        + '</div>';
      b.onclick = function () {
        chosenCar = i;
        previewSel = i;
        beep(700, 0.08, 0.15);
        Array.prototype.forEach.call(wrap.children, function (c2, k) {
          c2.style.borderColor = k === i ? "#7fd0ff" : "rgba(255,255,255,0.25)";
          c2.style.background = k === i ? "rgba(127,208,255,0.18)" : "rgba(255,255,255,0.06)";
        });
      };
      if (i === 0) {
        b.style.borderColor = "#7fd0ff";
        b.style.background = "rgba(127,208,255,0.18)";
      }
      wrap.appendChild(b);
      makePreview(b.querySelector("canvas"), i);
    });
    tickPreviews();
    const sb = el("menu-start");
    if (sb) sb.onclick = function () {
      initAudio(); // user gesture: safe to start the AudioContext
      beep(880, 0.12, 0.2);
      el("menu").style.display = "none";
      raceStarted = true;
      if (menuRaf) { cancelAnimationFrame(menuRaf); menuRaf = null; }
      // the player drives the chosen model: swap it into engine slot 0
      if (window.DotNet)
        DotNet.invokeMethodAsync("wasm-racer", "SetPlayerCar", chosenCar);
      if (chosenCar !== 0 && cars[chosenCar]) {
        const t = cars[0];
        cars[0] = cars[chosenCar];
        cars[chosenCar] = t;
      }
    };
  }
  window.showResult = function (best, pos) {
    const r = el("result");
    if (r) {
      r.style.display = "flex";
      const line = el("result-line");
      if (line) line.textContent = "Finished " + pos + " · best lap " + best;
      beep(660, 0.18, 0.25);
      setTimeout(function () { beep(830, 0.18, 0.25); }, 180);
      setTimeout(function () { beep(990, 0.4, 0.25); }, 360);
    }
  };

  // ---------- audio ----------
  // Player engine is fully synthesised (oscillator stack); a CC0 recording
  // (domasx2, OpenGameArt) is kept only for the distant rival voices;
  // wind + screech are synthesised noise.
  let AC = null, engLayers = null, engReady = false, engBuf = null,
      engGain = null, engFilter = null, windGain = null, screechGain = null;
  let engOscNode = null, engOsc2 = null, engSubNode = null;
  let engNoiseGain = null, v8Src = null;
  let masterComp = null;
  let audioOn = false, lastCd = null, lastGear = -1, lastShiftT = 0;
  function initAudio() {
    if (audioOn) return;
    audioOn = true;
    try {
      AC = new (window.AudioContext || window.webkitAudioContext)();
    } catch (e) { return; }
    // Master bus with a gentle limiter: engine + rivals + wind summed
    // straight to the output clipped on fast chicanes (crackle).
    masterComp = AC.createDynamicsCompressor();
    masterComp.threshold.value = -10;
    masterComp.ratio.value = 6;
    masterComp.attack.value = 0.004;
    masterComp.release.value = 0.18;
    masterComp.connect(AC.destination);
    // wind: looped noise through a bandpass, gain scales with speed
    const len = AC.sampleRate * 2;
    const buf = AC.createBuffer(1, len, AC.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const noise = AC.createBufferSource(); noise.buffer = buf; noise.loop = true;
    const bp = AC.createBiquadFilter();
    bp.type = "bandpass"; bp.frequency.value = 700; bp.Q.value = 0.6;
    windGain = AC.createGain(); windGain.gain.value = 0;
    noise.connect(bp); bp.connect(windGain); windGain.connect(masterComp);
    noise.start();
    // tyre screech: looped noise through a narrow high bandpass
    const n2 = AC.createBufferSource(); n2.buffer = buf; n2.loop = true;
    n2.playbackRate.value = 1.7;
    const sc = AC.createBiquadFilter();
    sc.type = "bandpass"; sc.frequency.value = 2400; sc.Q.value = 5;
    screechGain = AC.createGain(); screechGain.gain.value = 0;
    n2.connect(sc); sc.connect(screechGain); screechGain.connect(masterComp);
    n2.start();
    // Two real engine recordings (high + low layers) mixed through a
    // rasp boost and soft distortion: a race car roar, not a hum.
    const shaper = AC.createWaveShaper();
    // 4x oversampling: without it the distortion aliases into crackle.
    shaper.oversample = "4x";
    const n = 1024, curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = i * 2 / n - 1;
      curve[i] = 2.6 * x / (1 + 0.45 * Math.abs(x));
    }
    shaper.curve = curve;
    const rasp = AC.createBiquadFilter();
    rasp.type = "peaking"; rasp.frequency.value = 2600; rasp.Q.value = 1.1;
    rasp.gain.value = 7;
    // Pre-gain: the summed layers are hot; fed straight in they pin the
    // waveshaper against the curve's clamp, and the flat-topped clipping
    // crackles. Attenuating first keeps the distortion soft.
    const raspIn = AC.createGain();
    raspIn.gain.value = 0.45;
    raspIn.connect(rasp);
    const hp = AC.createBiquadFilter();
    hp.type = "highpass"; hp.frequency.value = 55;
    engGain = AC.createGain();
    engGain.gain.value = 0;
    rasp.connect(shaper); shaper.connect(hp); hp.connect(engGain);
    engGain.connect(masterComp);
    // Fully synthesised player engine. The CC0 recordings fought us the
    // whole way (loop repeats, resampler crackle at high pitch), so the
    // player car now uses oscillators: two detuned saws at the firing
    // frequency, a sub square for body, and intake noise — clean and
    // aggressive at any rev range.
    const engMix = AC.createGain();
    engMix.gain.value = 1;
    function mkOsc(type, gain) {
      const o = AC.createOscillator(); o.type = type;
      const g = AC.createGain(); g.gain.value = gain;
      o.connect(g); g.connect(engMix); o.start();
      return o;
    }
    // The synth is now a quiet surge/pitch layer under the V8 recording,
    // not the whole voice.
    engOscNode = mkOsc("sawtooth", 0.20);
    engOsc2 = mkOsc("sawtooth", 0.13);
    engSubNode = mkOsc("square", 0.18);
    // intake/exhaust rush, scaled with revs
    const enz = AC.createBufferSource(); enz.buffer = buf; enz.loop = true;
    const enzf = AC.createBiquadFilter();
    enzf.type = "bandpass"; enzf.frequency.value = 1600; enzf.Q.value = 0.7;
    engNoiseGain = AC.createGain(); engNoiseGain.gain.value = 0;
    enz.connect(enzf); enzf.connect(engNoiseGain);
    engNoiseGain.connect(engMix);
    enz.start();
    engMix.connect(raspIn);
    // Slow LFO wobble keeps the firing pitch organic.
    const lfo = AC.createOscillator(); lfo.frequency.value = 0.9;
    const lfoG = AC.createGain(); lfoG.gain.value = 2.5;
    lfo.connect(lfoG); lfoG.connect(engOscNode.frequency);
    lfo.start();

    // Real V8 body (DerMeehdrescher, CC-BY-SA; loop-smoothed offline):
    // played at a low rate so the resampler stays clean.
    fetch("audio/engine_v8.wav").then(function (r) { return r.arrayBuffer(); })
      .then(function (ab) { return AC.decodeAudioData(ab); })
      .then(function (b) {
        v8Src = AC.createBufferSource();
        v8Src.buffer = b; v8Src.loop = true;
        const g = AC.createGain(); g.gain.value = 0.95;
        v8Src.connect(g); g.connect(raspIn);
        v8Src.start();
      });

    // The old recording stays available for the rival voices.
    fetch("audio/engine_loop.wav").then(function (r) { return r.arrayBuffer(); })
      .then(function (ab) { return AC.decodeAudioData(ab); })
      .then(function (b) { engBuf = b; engReady = true; });
    startMusic();
  }
  function beep(freq, dur, vol) {
    if (!AC) return;
    const o = AC.createOscillator(), g = AC.createGain();
    o.type = "square"; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, AC.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + dur);
    o.connect(g); g.connect(AC.destination);
    o.start(); o.stop(AC.currentTime + dur);
  }
  const GEAR_TH = [0, 10, 22, 36, 52, 66, 80]; // m/s, matches Engine.GearOf
  function updateAudio(mph) {
    if (!AC) return;
    const v = mph / 2.23694;
    // Hysteresis around each threshold: hovering exactly at a gear point
    // used to flicker the gear every frame, retriggering the shift zip and
    // gain dip dozens of times a second — an audible crackle/buzz.
    const HY = 1.5;
    let g = lastGear >= 0 ? Math.min(5, lastGear) : 0;
    while (g < 5 && v > GEAR_TH[g + 1] + HY) g++;
    while (g > 0 && v < GEAR_TH[g] - HY) g--;
    const lo = GEAR_TH[g], hi = GEAR_TH[g + 1];
    const rpm01 = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
    if (engOscNode) {
      // Firing frequency follows engine revs: it sweeps up through each
      // gear and drops on shifts — the classic racing-game surge. The
      // detuned second saw adds beating; the LFO adds organic wobble.
      const rpmAll = Math.min(1, (g + rpm01) / 6);
      const f = 48 + rpmAll * 250;
      engOscNode.frequency.setTargetAtTime(f, AC.currentTime, 0.04);
      engOsc2.frequency.setTargetAtTime(f * 1.007, AC.currentTime, 0.04);
      engSubNode.frequency.setTargetAtTime(f * 0.5, AC.currentTime, 0.04);
      if (engNoiseGain)
        engNoiseGain.gain.setTargetAtTime(
          0.03 + rpm01 * 0.09, AC.currentTime, 0.08);
      // The V8 recording tracks revs too, but stays under 1.6x rate.
      if (v8Src)
        v8Src.playbackRate.setTargetAtTime(
          0.85 + rpmAll * 0.7 + g * 0.03, AC.currentTime, 0.05);
    }
    if (engGain) {
      if (g !== lastGear) {
        lastGear = g;
        const t = AC.currentTime;
        engGain.gain.cancelScheduledValues(t);
        engGain.gain.setValueAtTime(Math.max(0.001, engGain.gain.value * 0.35), t);
        engGain.gain.setTargetAtTime(0.2 + rpm01 * 0.12, t + 0.07, 0.05);
        // Rate-limit the shift sample: even a legitimate rapid double
        // shift shouldn't machine-gun the zip/thump.
        if (t - lastShiftT > 0.18) { lastShiftT = t; shiftSound(); }
      } else {
        engGain.gain.setTargetAtTime(0.22 + rpm01 * 0.14, AC.currentTime, 0.06);
      }
    }
    windGain.gain.setTargetAtTime(Math.min(1, mph / 179) * 0.05,
      AC.currentTime, 0.1);
    const steer = leftHeld || rightHeld;
    screechGain.gain.setTargetAtTime(
      steer && v > 22 ? 0.06 * Math.min(1, v / 70) : 0, AC.currentTime, 0.09);
  }

  // Rival engines: the nearest cars in the field are audible, panned by
  // bearing and pitched by their speed, so battles have sound.
  let rivalVoices = [];
  const carPrev = [];
  let lastRdt = 0.016;
  const _rd = new THREE.Vector3(), _rr = new THREE.Vector3();
  function updateRivalAudio() {
    if (!AC || !engBuf) return;
    if (!rivalVoices.length) {
      for (let i = 0; i < 3; i++) {
        const s = AC.createBufferSource();
        s.buffer = engBuf; s.loop = true;
        const g = AC.createGain(); g.gain.value = 0;
        const p = AC.createStereoPanner();
        s.connect(g); g.connect(p); p.connect(masterComp);
        s.start();
        rivalVoices.push({ s: s, g: g, p: p });
      }
    }
    const pl = carCur[0];
    if (!pl) return;
    const px = pl[12], pz = pl[14];
    camera.getWorldDirection(_rd);
    _rr.crossVectors(_rd, camera.up).normalize();
    const cand = [];
    for (let i = 1; i < cars.length; i++) {
      const c = carCur[i];
      if (!c) continue;
      const dx = c[12] - px, dz = c[14] - pz;
      const d = Math.hypot(dx, dz);
      let v = 0;
      if (carPrev[i]) {
        const mv = Math.hypot(c[12] - carPrev[i][0], c[14] - carPrev[i][1]);
        v = v * 0.7 + (mv / Math.max(0.008, lastRdt)) * 0.3;
      }
      carPrev[i] = [c[12], c[14]];
      cand.push({ d: d, v: v, dx: dx, dz: dz });
    }
    cand.sort(function (a, b) { return a.d - b.d; });
    for (let k = 0; k < rivalVoices.length; k++) {
      const voice = rivalVoices[k];
      const c = cand[k];
      if (!c || c.d > 90) {
        voice.g.gain.setTargetAtTime(0, AC.currentTime, 0.1);
        continue;
      }
      const prox = Math.max(0, 1 - c.d / 90);
      voice.g.gain.setTargetAtTime(0.11 * prox * prox + 0.01 * prox,
        AC.currentTime, 0.08);
      const norm = Math.hypot(c.dx, c.dz) || 1;
      const pan = (c.dx * _rr.x + c.dz * _rr.z) / norm;
      voice.p.pan.setTargetAtTime(Math.max(-1, Math.min(1, pan)),
        AC.currentTime, 0.08);
      voice.s.playbackRate.setTargetAtTime(
        0.7 + Math.min(1, c.v / 80) * 1.15, AC.currentTime, 0.08);
    }
  }

  // gear change: pneumatic shift zip + exhaust thump (not a square blip)
  function shiftSound() {
    if (!AC) return;
    const t = AC.currentTime;
    const len = Math.floor(AC.sampleRate * 0.14);
    const b = AC.createBuffer(1, len, AC.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < len; i++)
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2);
    const s = AC.createBufferSource(); s.buffer = b;
    const bp = AC.createBiquadFilter();
    bp.type = "bandpass"; bp.frequency.value = 950; bp.Q.value = 1.1;
    const g = AC.createGain(); g.gain.value = 0.30;
    s.connect(bp); bp.connect(g); g.connect(AC.destination); s.start(t);
    const o = AC.createOscillator(), og = AC.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.11);
    og.gain.setValueAtTime(0.28, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
    o.connect(og); og.connect(AC.destination);
    o.start(t); o.stop(t + 0.15);
  }

  // ---------- background music (128 BPM loop: kick/hat/bass/arp/pad) ----------
  let musicGain = null, musicDelay = null, mTimer = null, mStep = 0, mNext = 0;
  let musicOn = true;
  // Am - F - C - G: [bass, chord tones...]
  const PROG = [
    [55.00, 220.00, 261.63, 329.63],
    [43.65, 174.61, 220.00, 261.63],
    [65.41, 196.00, 261.63, 329.63],
    [49.00, 196.00, 246.94, 293.66]
  ];
  function padNote(f, t, dur) {
    const o = AC.createOscillator(), g = AC.createGain(),
          lp = AC.createBiquadFilter();
    o.type = "sawtooth"; o.frequency.value = f;
    o.detune.value = (Math.random() - 0.5) * 10;
    lp.type = "lowpass"; lp.frequency.value = 1100;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.03, t + 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(lp); lp.connect(g); g.connect(musicGain);
    o.start(t); o.stop(t + dur + 0.05);
  }
  function kick(t) {
    const o = AC.createOscillator(), g = AC.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(130, t);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    g.gain.setValueAtTime(0.5, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    o.connect(g); g.connect(musicGain);
    o.start(t); o.stop(t + 0.18);
  }
  function hat(t, vol) {
    const len = Math.floor(AC.sampleRate * 0.05);
    const b = AC.createBuffer(1, len, AC.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const s = AC.createBufferSource(); s.buffer = b;
    const hp = AC.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 6000;
    const g = AC.createGain(); g.gain.value = vol;
    s.connect(hp); hp.connect(g); g.connect(musicGain); s.start(t);
  }
  function bassNote(f, t) {
    const o = AC.createOscillator(), g = AC.createGain(), lp = AC.createBiquadFilter();
    o.type = "sawtooth"; o.frequency.value = f;
    lp.type = "lowpass";
    lp.frequency.setValueAtTime(750, t);
    lp.frequency.exponentialRampToValueAtTime(180, t + 0.18);
    g.gain.setValueAtTime(0.22, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    o.connect(lp); lp.connect(g); g.connect(musicGain);
    o.start(t); o.stop(t + 0.22);
  }
  function arpNote(f, t, vol) {
    const o = AC.createOscillator(), g = AC.createGain();
    o.type = "square"; o.frequency.value = f;
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
    o.connect(g); g.connect(musicGain);
    if (musicDelay) g.connect(musicDelay);
    o.start(t); o.stop(t + 0.12);
  }
  function scheduleMusic() {
    const STEP = 60 / 128 / 4; // 16th note at 128 BPM
    while (mNext < AC.currentTime + 0.6) {
      const ch = PROG[(mStep >> 4) % 4];
      const pos = mStep & 15;
      if (pos % 4 === 0) kick(mNext);
      if (pos % 4 === 2) hat(mNext, 0.05);
      if (pos % 2 === 0) bassNote(ch[0] * (pos === 6 || pos === 14 ? 2 : 1), mNext);
      arpNote(ch[1 + ((pos * 3) % 3)] * (pos % 8 < 4 ? 2 : 4), mNext, 0.045);
      if (pos === 0) for (let i = 1; i < ch.length; i++)
        padNote(ch[i], mNext, STEP * 16 * 0.95);
      mStep++;
      mNext += STEP;
    }
  }
  // CC0 guitar-rock tracks (Umplix, OpenGameArt) — real performances
  // instead of chiptune synths. The playlist is shuffled at race start and
  // re-shuffled to a different random track on every lap change, so no two
  // races play in the same order. The final lap ramps the current track's
  // playback rate up ~12% as the climax.
  const MUSIC_TRACKS = [
    "audio/super_wreck_roadway_loop.ogg",
    "audio/rock_theme_3_loop.ogg",
    "audio/results_loop.ogg"
  ];
  // The bed sits under the engines; 0.4 and 0.62 both got masked by the
  // engine bus in testing. This is the soundtrack now, not background.
  const MUSIC_VOL = 0.85;
  let musicBufs = [];
  let musicSrc = null, musicTrack = -1, musicInClimax = false, musicLastLap = "";
  let musicIsIntro = false;
  function swapMusicBuf(buf) {
    try { if (musicSrc) musicSrc.stop(); } catch (e) { }
    musicSrc = AC.createBufferSource();
    musicSrc.buffer = buf; musicSrc.loop = true;
    musicSrc.connect(musicGain);
    musicSrc.start();
  }
  function pickTrack(except) {
    if (MUSIC_TRACKS.length < 2) return 0;
    let i;
    do { i = Math.floor(Math.random() * MUSIC_TRACKS.length); } while (i === except);
    return i;
  }
  function playMusicTrack(idx) {
    const buf = musicBufs[idx];
    if (!buf || !AC) return;
    musicTrack = idx;
    musicInClimax = false;
    musicIsIntro = false;
    if (musicSrc) {
      // crossfade out, swap, fade back in
      musicGain.gain.setTargetAtTime(0.0001, AC.currentTime, 0.25);
      setTimeout(function () { swapMusicBuf(buf); }, 650);
      setTimeout(function () {
        musicGain.gain.setTargetAtTime(musicOn ? MUSIC_VOL : 0,
          AC.currentTime, 0.25);
      }, 700);
    } else {
      swapMusicBuf(buf);
    }
  }
  // Cinematic intro (ISAo / Airyluvs) plays from lights-out until the
  // first lap completes, then the shuffled rock playlist takes over.
  const INTRO_TRACK = "audio/intro_battle.ogg";
  function loadRockTrack(i) {
    fetch(MUSIC_TRACKS[i]).then(function (r) { return r.arrayBuffer(); })
      .then(function (ab) { return AC.decodeAudioData(ab); })
      .then(function (buf) {
        musicBufs[i] = buf;
        // if the intro never made it, fall back to the rock playlist
        if (!musicSrc) playMusicTrack(pickTrack(-1));
      });
  }
  function startMusic() {
    if (!AC || musicBufs.length) return;
    musicBufs = new Array(MUSIC_TRACKS.length).fill(null);
    musicGain = AC.createGain();
    musicGain.gain.value = musicOn ? MUSIC_VOL : 0;
    musicGain.connect(AC.destination);
    MUSIC_TRACKS.forEach(function (_, i) { loadRockTrack(i); });
    fetch(INTRO_TRACK).then(function (r) { return r.arrayBuffer(); })
      .then(function (ab) { return AC.decodeAudioData(ab); })
      .then(function (buf) {
        swapMusicBuf(buf);
        musicIsIntro = true;
      })
      .catch(function () { /* rock fallback already loading */ });
  }
  function setMusicClimax() {
    // playbackRate is an AudioParam, so the ramp is click-free — no need
    // for separate pre-rendered climax files.
    if (!AC || !musicSrc || musicInClimax) return;
    musicInClimax = true;
    musicSrc.playbackRate.setTargetAtTime(1.12, AC.currentTime, 0.5);
  }
  function onLapHud(laps) {
    if (typeof laps !== "string") return;
    if (laps.indexOf("3/3") === 0) { setMusicClimax(); musicLastLap = laps; return; }
    if (musicLastLap && laps !== musicLastLap && laps.indexOf("1/3") !== 0) {
      // lap completed: the intro hands over to the shuffled rock
      // playlist, after which every lap shuffles again
      if (musicIsIntro) { musicIsIntro = false; playMusicTrack(pickTrack(-1)); }
      else playMusicTrack(pickTrack(musicTrack));
    }
    musicLastLap = laps;
  }
  window.addEventListener("keydown", function (e) {
    if (e.code !== "KeyM") return;
    musicOn = !musicOn;
    if (musicGain) musicGain.gain.value = musicOn ? MUSIC_VOL : 0;
  });

  // Debug hook for headless audio analysis (crackle isolation tests).
  window.__audioDbg = function () {
    return {
      AC: AC, masterComp: masterComp, engGain: engGain,
      musicGain: musicGain, rivalVoices: rivalVoices,
      engLayers: engLayers
    };
  };

  window.setHud = function (speed, lapTime, laps, best, pos, countdown, gear, standing) {
    const eSpeed = el("hud-speed"), eLap = el("hud-lap"), eLaps = el("hud-laps"),
          eBest = el("hud-best"), ePos = el("hud-pos"), eCd = el("countdown"),
          eGear = el("hud-gear"), eStand = el("hud-standing");
    playerMs = (parseInt(speed, 10) || 0) / 2.23694;
    if (eSpeed) eSpeed.textContent = speed;
    if (eLap) eLap.textContent = lapTime;
    if (eLaps) eLaps.textContent = laps;
    onLapHud(laps);
    if (eStand && standing) {
      let html = "";
      const rows = standing.split(";");
      for (let i = 0; i < rows.length; i++) {
        const parts = rows[i].split("|");
        const me = parts[0] === "YOU";
        html += '<div style="display:flex; gap:8px; padding:1px 0;'
          + (me ? " color:#7fd0ff; font-weight:700;" : "") + '">'
          + '<span style="width:14px; text-align:right; color:#9fb0c0;">'
          + (i + 1) + '</span>'
          + '<span style="flex:1;">' + parts[0] + '</span>'
          + '<span style="width:44px; text-align:right;">'
          + (me ? "" : parts[1]) + '</span></div>';
      }
      eStand.innerHTML = html;
    }
    if (eBest) eBest.textContent = best;
    if (ePos) ePos.textContent = pos;
    if (eGear) eGear.textContent = gear || "-";
    if (eCd) {
      eCd.textContent = countdown || "";
      eCd.style.opacity = countdown ? "1" : "0";
    }
    updateAudio(parseInt(speed, 10) || 0);
    if (countdown !== lastCd) {
      lastCd = countdown;
      if (countdown) beep(600, 0.15, 0.2);
      else if (raceStarted) beep(950, 0.35, 0.25); // lights out
    }
    drawMinimap();
  };

  // ---------- racing line + braking chevrons ----------
  const chevrons = [];
  let chevMats = null;
  let playerMs = 0; // player speed m/s, mirrored from the HUD

  // Ideal line: iterate the centreline towards the midpoint of its
  // neighbours, clamped inside the tarmac — the classic shortest-path
  // approximation. Corner speed comes from curvature; a min-blur pushes
  // braking marks ahead of each corner so they are visible in time.
  function buildRacingLine(tx, tz, nx, nz, ty, n) {
    const m = Math.floor(n / 2);
    const rx = new Float32Array(m), rz = new Float32Array(m);
    const cx0 = new Float32Array(m), cz0 = new Float32Array(m);
    const nx0 = new Float32Array(m), nz0 = new Float32Array(m);
    for (let i = 0; i < m; i++) {
      const j = i * 2;
      rx[i] = cx0[i] = tx[j]; rz[i] = cz0[i] = tz[j];
      nx0[i] = nx[j]; nz0[i] = nz[j];
    }
    const LIM = ROAD_HALF - 4;
    for (let it = 0; it < 300; it++)
      for (let i = 0; i < m; i++) {
        const a = (i + m - 1) % m, b = (i + 1) % m;
        rx[i] += ((rx[a] + rx[b]) / 2 - rx[i]) * 0.4;
        rz[i] += ((rz[a] + rz[b]) / 2 - rz[i]) * 0.4;
        const off = (rx[i] - cx0[i]) * nx0[i] + (rz[i] - cz0[i]) * nz0[i];
        if (off > LIM || off < -LIM) {
          const cl = off > LIM ? LIM : -LIM;
          rx[i] = cx0[i] + nx0[i] * cl;
          rz[i] = cz0[i] + nz0[i] * cl;
        }
      }
    const vT = new Float32Array(m);
    for (let i = 0; i < m; i++) {
      const a = (i + 2) % m, b = (i + m - 2) % m;
      const ax = rx[a] - rx[i], az = rz[a] - rz[i];
      const bx = rx[b] - rx[i], bz = rz[b] - rz[i];
      const A = Math.hypot(ax, az), B = Math.hypot(bx, bz),
            Cc = Math.hypot(ax - bx, az - bz);
      const R = (A * B * Cc) / Math.max(1e-6, Math.abs(ax * bz - az * bx));
      vT[i] = Math.min(80, Math.sqrt(26 * R));
    }
    for (let pass = 0; pass < 4; pass++)
      for (let i = 0; i < m; i++) {
        const a = (i + m - 1) % m, b = (i + 1) % m;
        vT[i] = Math.min(vT[i],
          0.25 * vT[a] + 0.5 * vT[i] + 0.25 * vT[b]);
      }
    // Paint chevrons along the line, colour-coded by corner speed:
    // green = flat out, yellow = lift, red = brake.
    const geo = new THREE.BufferGeometry();
    const w = 2.6, ln = 2.0;
    geo.setAttribute("position",
      new THREE.Float32BufferAttribute([0, 0, ln, -w, 0, -ln, w, 0, -ln], 3));
    geo.computeVertexNormals();
    // DoubleSide: the triangle winds downward, and front-side culling would
    // hide it from the chase camera above. toneMapped=false keeps the paint
    // colours saturated instead of ACES-washed pastels.
    // lin(): sRGB→linear so the output encoding returns the exact paint
    // colour instead of a washed pastel.
    chevMats = {
      g: new THREE.MeshBasicMaterial({ color: lin(0x2bc42b), transparent: true, opacity: 0.9, side: THREE.DoubleSide, toneMapped: false }),
      y: new THREE.MeshBasicMaterial({ color: lin(0xe8b400), transparent: true, opacity: 0.9, side: THREE.DoubleSide, toneMapped: false }),
      r: new THREE.MeshBasicMaterial({ color: lin(0xd42a2a), transparent: true, opacity: 0.9, side: THREE.DoubleSide, toneMapped: false })
    };
    for (let i = 0; i < m; i += 1) {
      const j = (i + 1) % m;
      const dx = rx[j] - rx[i], dz = rz[j] - rz[i];
      const mesh = new THREE.Mesh(geo, chevMats.g);
      // Height comes from the same segment interpolation the road band
      // uses: the racing line sits laterally off the centreline, so on
      // slopes a single sample height could sink the chevron under the
      // tarmac. A little clearance on top stops z-fighting at range.
      const a = i * 2, b = (a + 2) % n;
      const ax = tx[b] - tx[a], az = tz[b] - tz[a];
      let s = ((rx[i] - tx[a]) * ax + (rz[i] - tz[a]) * az) / (ax * ax + az * az || 1);
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const y = ty[a] * (1 - s) + ty[b] * s + 0.22;
      mesh.position.set(rx[i], y, rz[i]);
      mesh.rotation.y = Math.atan2(dx, dz);
      scene.add(mesh);
      chevrons.push({ x: rx[i], z: rz[i], v: vT[i], mesh: mesh, st: -1 });
    }
  }

  // Chevron colours: green when the current speed is fine for the corner,
  // amber as an advance warning when it isn't, and red ONLY inside the
  // braking zone — the distance it would take to shed the excess speed at
  // ~12 m/s². Far-away chevrons never go red.
  function updateChevrons() {
    if (!chevrons.length || !chevMats) return;
    const c0 = carCur[0];
    if (!c0) return;
    const pv = playerMs;
    const px = c0[12], pz = c0[14];
    for (let i = 0; i < chevrons.length; i++) {
      const ch = chevrons[i];
      let st = 0;
      if (pv > ch.v) {
        const dx = ch.x - px, dz = ch.z - pz;
        const d = Math.sqrt(dx * dx + dz * dz);
        const brakeDist = (pv * pv - ch.v * ch.v) / 24; // v²-u² over 2a
        st = d <= brakeDist ? 2 : 1;
      }
      if (st !== ch.st) {
        ch.st = st;
        ch.mesh.material = st === 0 ? chevMats.g
          : st === 1 ? chevMats.y : chevMats.r;
      }
    }
  }

  let mini = null;
  function drawMinimap() {
    const cv = el("hud-minimap");
    if (!cv || !mini) return;
    const g = cv.getContext("2d");
    g.clearRect(0, 0, 160, 160);
    g.strokeStyle = "rgba(255,255,255,0.55)";
    g.lineWidth = 2;
    g.beginPath();
    for (let i = 0; i < mini.tx.length; i++) {
      const x = mini.tx[i] * mini.s + mini.ox;
      const y = mini.tz[i] * mini.s + mini.oz;
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.closePath();
    g.stroke();
    for (let i = 0; i < cars.length; i++) {
      const c2 = carCur[i];
      if (!c2) continue;
      const x = c2[12] * mini.s + mini.ox;
      const y = c2[14] * mini.s + mini.oz;
      g.fillStyle = i === 0 ? "#7fd0ff" : "rgba(255,255,255,0.85)";
      g.beginPath();
      g.arc(x, y, i === 0 ? 3.2 : 2.2, 0, 6.2832);
      g.fill();
    }
  }

  // ---------- road & scenery ----------
  const ROAD_HALF = 13; // must match Engine.RoadHalf

  // Deterministic PRNG so scenery placement is stable between runs.
  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function buildScenery(csv) {
    const d = parse(csv); // N, then x,z,nx,nz,y per sample
    const n = d[0] | 0;
    const tx = new Float32Array(n), tz = new Float32Array(n),
          nx = new Float32Array(n), nz = new Float32Array(n),
          ty = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      tx[i] = d[1 + i * 5]; tz[i] = d[2 + i * 5];
      nx[i] = d[3 + i * 5]; nz[i] = d[4 + i * 5];
      ty[i] = d[5 + i * 5];
    }
    window.__track = { tx: tx, tz: tz, n: n }; // debug: headless placement tests

    // Minimap projection (track outline fitted into the 160px HUD canvas).
    let mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9;
    for (let i = 0; i < n; i++) {
      if (tx[i] < mnx) mnx = tx[i];
      if (tx[i] > mxx) mxx = tx[i];
      if (tz[i] < mnz) mnz = tz[i];
      if (tz[i] > mxz) mxz = tz[i];
    }
    const pad = 16;
    const ms = (160 - pad * 2) / Math.max(mxx - mnx, mxz - mnz);
    mini = { tx: tx, tz: tz, s: ms,
             ox: pad - mnx * ms, oz: pad - mnz * ms };

    // Terrain heightfield: rolling hills away from the track; the road bed
    // follows the track elevation so the circuit sits on a smooth embankment.
    function terrainH(x, z) {
      let bd2 = Infinity, bi = 0;
      for (let i = 0; i < n; i += 2) {
        const dx = tx[i] - x, dz = tz[i] - z;
        const dd = dx * dx + dz * dz;
        if (dd < bd2) { bd2 = dd; bi = i; }
      }
      const dist = Math.sqrt(bd2);
      // Refine the nearest sample (the coarse search can lock onto a
      // neighbour on inside curves, which mounded terrain through the
      // tarmac).
      for (let k = bi - 3; k <= bi + 3; k++) {
        const ii = (k + n) % n;
        const dx = tx[ii] - x, dz = tz[ii] - z;
        const dd = dx * dx + dz * dz;
        if (dd < bd2) { bd2 = dd; bi = ii; }
      }
      // Interpolate the bed along the nearest segment: a stepped ty[bi] made
      // the terrain bleed through the tarmac on slopes and corners.
      const j = (bi + 1) % n;
      const ax = tx[j] - tx[bi], az = tz[j] - tz[bi];
      const al = ax * ax + az * az || 1;
      let s = ((x - tx[bi]) * ax + (z - tz[bi]) * az) / al;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      // Sink the bed well below the tarmac: mesh vertices interpolate
      // linearly between samples, and a shallow sink let grass poke through
      // the road on curves.
      const bed = ty[bi] * (1 - s) + ty[j] * s - 0.45;
      // Region mask so some areas stay flat valleys and others ridge up.
      const mask = 0.5 + 0.5 * Math.sin(x * 0.0016 + 0.9) * Math.cos(z * 0.0013 + 2.4);
      const noise = 8 * Math.sin(x * 0.004 + 1.7) * Math.cos(z * 0.0035 + 0.6)
        + 5 * Math.sin(x * 0.0093 + 2.9) * Math.sin(z * 0.0081 + 0.4)
        + mask * (3.0 * Math.sin(x * 0.021 + 0.8) * Math.cos(z * 0.017 + 2.2)
               + 1.6 * Math.cos(x * 0.045 + 1.9) * Math.sin(z * 0.039 + 0.7));
      // Wide, gentle corridor: hills fade in far from the circuit instead of
      // walling up beside it (the "floating ribbon" look).
      let t = (dist - 30) / 80;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      t = t * t * (3 - 2 * t); // smoothstep blend from road bed to hills
      const att = 0.35 + 0.65 * t; // damp hill amplitude near the track
      // Distant ridges: a mountain skyline on the horizon instead of empty air.
      const farT = (dist - 300) / 800;
      const ft = farT < 0 ? 0 : farT > 1 ? 1 : farT;
      const ridge = 120 * Math.sin(x * 0.0011 + 2.2) * Math.sin(z * 0.0013 + 0.8)
        + 60 * Math.sin(x * 0.0023 + 1.1) * Math.cos(z * 0.0019 + 2.6);
      return bed * (1 - t) + noise * att * t
        + ridge * ft * ft * (3 - 2 * ft);
    }

    // Textured grass ground, displaced by the heightfield.
    const groundMat = new THREE.MeshStandardMaterial({
      roughness: 1.0, vertexColors: true });
    const grassTex = new THREE.TextureLoader().load("textures/grass_diff.jpg", function (t) {
      // The source diffuse is dry tan; remap it to lush turf green at load
      // time (detail preserved) so the ground reads as grass, not desert.
      const cv = document.createElement("canvas");
      cv.width = t.image.width; cv.height = t.image.height;
      const cg2 = cv.getContext("2d");
      cg2.drawImage(t.image, 0, 0);
      const im = cg2.getImageData(0, 0, cv.width, cv.height);
      const px = im.data;
      for (let i = 0; i < px.length; i += 4) {
        px[i] = Math.min(255, px[i] * 0.42);
        px[i + 1] = Math.min(255, px[i + 1] * 1.00);
        px[i + 2] = Math.min(255, px[i + 2] * 0.42);
      }
      cg2.putImageData(im, 0, 0);
      const gtex = new THREE.CanvasTexture(cv);
      gtex.wrapS = gtex.wrapT = THREE.RepeatWrapping;
      gtex.repeat.set(320, 320);
      gtex.encoding = THREE.sRGBEncoding;
      gtex.anisotropy = 8;
      groundMat.map = gtex;
      groundMat.needsUpdate = true;
      // Derive a tiling normal map from the diffuse luminance so the grass
      // surface catches sunlight with micro-relief instead of reading flat.
      const nrm = normalTextureFrom(t.image, 512);
      if (nrm) {
        nrm.wrapS = nrm.wrapT = THREE.RepeatWrapping;
        nrm.repeat.set(320, 320);
        groundMat.normalMap = nrm;
        groundMat.normalScale = new THREE.Vector2(0.9, 0.9);
        groundMat.needsUpdate = true;
      }
    });
    const groundGeo = new THREE.PlaneGeometry(6000, 6000, 480, 480);
    groundGeo.rotateX(-Math.PI / 2);
    const gp = groundGeo.attributes.position;
    const gcol = new Float32Array(gp.count * 3);
    for (let vi = 0; vi < gp.count; vi++) {
      const x = gp.getX(vi), z = gp.getZ(vi);
      gp.setY(vi, terrainH(x, z));
      // Multi-scale meadow tinting: regional, kilometre, hectometre and
      // decametre-scale patches plus dry yellowing, so the grass reads as
      // varied turf near AND far instead of one flat colour.
      const p1 = Math.sin(x * 0.0021 + 2.0) * Math.cos(z * 0.0018 + 0.9);
      const p2 = Math.sin(x * 0.006 + 1.1) * Math.cos(z * 0.005 + 2.3);
      const p3 = Math.sin(x * 0.017 + 0.4) * Math.cos(z * 0.015 + 1.7);
      const p4 = Math.sin(x * 0.041 + 2.6) * Math.cos(z * 0.037 + 0.8);
      let v = 0.5 + p1 * 0.26 + p2 * 0.20 + p3 * 0.26 + p4 * 0.18;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      const dry = Math.max(0, p1 - 0.5) * 0.9;
      // Wide multiplier range so turf patches read at driving distance
      // instead of one continuous felt-green.
      // Mown-turf stripes (real circuits are cut in bands): ±13% luminance
      // banding that instantly reads as maintained grass, not felt.
      const stripe = 0.82 + 0.36 * (0.5 + 0.5 * Math.sin(x * 0.45));
      gcol[vi * 3] = (0.25 + 0.95 * v + dry * 0.30) * stripe;
      gcol[vi * 3 + 1] = (0.40 + 1.00 * v + dry * 0.08) * stripe;
      gcol[vi * 3 + 2] = (0.22 + 0.60 * v) * stripe;
    }
    groundGeo.setAttribute("color", new THREE.BufferAttribute(gcol, 3));
    groundGeo.computeVertexNormals();
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.receiveShadow = true;
    scene.add(ground);

    // Asphalt road surface (textures load async and pop in).
    const asphalt = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0.0 });
    let kerbMatRed = null, kerbMatWhite = null;
    new THREE.TextureLoader().load("textures/asphalt_diff.jpg", function (t) {
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.encoding = THREE.sRGBEncoding;
      t.anisotropy = 8;
      asphalt.map = t; asphalt.needsUpdate = true;
      // Kerbs are road surface painted red/white: share the asphalt texture
      // so they carry real road grain (and damage reads as road damage).
      if (kerbMatRed) { kerbMatRed.map = t; kerbMatRed.needsUpdate = true; }
      if (kerbMatWhite) { kerbMatWhite.map = t; kerbMatWhite.needsUpdate = true; }
    });
    new THREE.TextureLoader().load("textures/asphalt_nor.jpg", function (t) {
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 8;
      asphalt.normalMap = t; asphalt.needsUpdate = true;
    });
    const roadY = Float32Array.from(ty, function (v) { return v + 0.02; });
    scene.add(bandMesh(tx, tz, nx, nz, 0, n, -ROAD_HALF, ROAD_HALF, roadY, true, asphalt, 24));

    // Kerbs: alternating red/white bands just outside both road edges, with
    // per-segment tint jitter and dirt patches so they aren't pristine.
    const kerbIn = ROAD_HALF, kerbOut = ROAD_HALF + 2.2;
    const crnd = mulberry32(4242);
    const redQ = [], whiteQ = [], redYs = [], whiteYs = [], redC = [], whiteC = [];
    // Weathering, not pattern: strict red/white alternation (as on a real
    // circuit) with dirt/faded/chipped segments so it isn't sterile.
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const yi = ty[i] + 0.05, yj = ty[j] + 0.05;
      const isRed = (i % 2) === 1;
      const chip = crnd() < 0.06;   // missing chunk → dark asphalt
      const dirt = crnd() < 0.30;
      const jit = 0.62 + crnd() * 0.5;
      // Each sample contributes one quad to EACH side array, so both color
      // arrays need an entry per sample (mismatched lengths = NaN = black).
      // Deep saturated red: bright red (0.8+) washes out to salmon under
      // ACES tone mapping, which is what made the kerbs read pink.
      // The kerbs now carry the asphalt map (mid-grey, ~0.2 linear), and the
      // vertex colour is a MULTIPLIER over it — compensate (>1 allowed) so
      // the paint still reads red/white instead of dark maroon.
      let cr, cg, cb, wr, wg, wb;
      if (chip) {
        cr = 0.35 * jit; cg = 0.33 * jit; cb = 0.30 * jit;
        wr = cr; wg = cg; wb = cb;
      } else {
        cr = 2.1 * jit; cg = 0.12 * jit + 0.02; cb = 0.13 * jit + 0.02;
        wr = 2.4 * jit; wg = 2.4 * jit; wb = 2.25 * jit;
        if (dirt) {
          // brown grime / rubber laydown
          cr = cr * 0.55 + 0.50; cg = cg * 0.55 + 0.32; cb = cb * 0.55 + 0.20;
          wr = wr * 0.6 + 0.50; wg = wg * 0.6 + 0.36; wb = wb * 0.6 + 0.24;
        } else if (crnd() < 0.25) {
          // faded paint
          cr = cr * 0.75 + 0.30; cg = cg * 0.75 + 0.27; cb = cb * 0.75 + 0.25;
          wr = wr * 0.75 + 0.30; wg = wg * 0.75 + 0.27; wb = wb * 0.75 + 0.25;
        }
      }
      redC.push(cr, cg, cb);
      whiteC.push(wr, wg, wb);
      const side = isRed ? redQ : whiteQ;
      const sideY = isRed ? redYs : whiteYs;
      side.push([tx[i] + nx[i] * kerbIn, tz[i] + nz[i] * kerbIn,
                 tx[i] + nx[i] * kerbOut, tz[i] + nz[i] * kerbOut,
                 tx[j] + nx[j] * kerbOut, tz[j] + nz[j] * kerbOut,
                 tx[j] + nx[j] * kerbIn, tz[j] + nz[j] * kerbIn]);
      sideY.push(yi, yi, yj, yi, yj, yj);
      const other = isRed ? whiteQ : redQ;
      const otherY = isRed ? whiteYs : redYs;
      // Reversed winding: with the original order these quads face downward
      // and get backface-culled, leaving only the +n side visible.
      other.push([tx[i] - nx[i] * kerbIn, tz[i] - nz[i] * kerbIn,
                  tx[j] - nx[j] * kerbIn, tz[j] - nz[j] * kerbIn,
                  tx[j] - nx[j] * kerbOut, tz[j] - nz[j] * kerbOut,
                  tx[i] - nx[i] * kerbOut, tz[i] - nz[i] * kerbOut]);
      otherY.push(yi, yj, yj, yi, yj, yi);
    }
    kerbMatRed = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, vertexColors: true });
    kerbMatWhite = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, vertexColors: true });
    // uvScale 6: asphalt tiles every 6 m of world space across the kerb.
    scene.add(quadMesh(redQ, Float32Array.from(redYs), false, kerbMatRed,
      6, Float32Array.from(redC)));
    scene.add(quadMesh(whiteQ, Float32Array.from(whiteYs), false, kerbMatWhite,
      6, Float32Array.from(whiteC)));

    // White edge lines just inside the kerbs.
    const lineY = Float32Array.from(ty, function (v) { return v + 0.03; });
    const lineMat = new THREE.MeshStandardMaterial({ color: 0xe9e9e9, roughness: 0.6 });
    scene.add(bandMesh(tx, tz, nx, nz, 0, n, 11.4, 12.2, lineY, false, lineMat, 0));
    scene.add(bandMesh(tx, tz, nx, nz, 0, n, -12.2, -11.4, lineY, false, lineMat, 0));

    // Trackside dressing: corner guardrails and grandstands.
    buildGuardrails(tx, tz, nx, nz, n, terrainH);
    buildFences(tx, tz, nx, nz, n, terrainH);
    buildLightPoles(tx, tz, nx, nz, n, terrainH);
    buildTireWalls(tx, tz, nx, nz, n, terrainH);
    buildAdBoards(tx, tz, nx, nz, n, terrainH);
    buildBackgroundForest(tx, tz, nx, nz, n, terrainH);
    buildDistantForests(tx, tz, nx, nz, n, terrainH);
    placeFarm(tx, tz, nx, nz, n, (n * 0.25) | 0, terrainH);
    placeGrandstand(tx, tz, nx, nz, ty, n, 6, terrainH);
    placeGrandstand(tx, tz, nx, nz, ty, n, (n / 2) | 0, terrainH);

    buildFinishLine(tx, tz, nx, nz, n, ty);
    placeGantry(tx, tz, n, ty);
    gridSlots(tx, tz, nx, nz, ty, n);
    scatterNature(tx, tz, nx, nz, n, terrainH);

    // Collision circles for the physics engine (trees/rocks beside the
    // circuit; tufts and flowers are cosmetic and skipped).
    (function sendObstacles() {
      const obs = [];
      scene.traverse(function (o) {
        if (!o.name || o.name.indexOf("prop:") !== 0) return;
        if (/tuft|flower/.test(o.name)) return;
        const nm = o.name.slice(5);
        const r = (nm === "rock_large" || nm === "sandstone") ? 2.6
          : nm === "rock" ? 1.8
            : nm === "bush" ? 1.3 : 2.2; // trunks/canopies
        obs.push(o.position.x.toFixed(1), o.position.z.toFixed(1), r.toFixed(1));
      });
      if (obs.length) toDotNet("AddObstacles", obs.join(","));
    })();

    buildRacingLine(tx, tz, nx, nz, ty, n);

    // Ground the trees: darken the turf under canopies so the forests sit on
    // the ground instead of floating on a uniform carpet (and the extra
    // tonal break-up kills the "one continuous green" read).
    (function groundAO() {
      const spots = [];
      scene.traverse(function (o) {
        if (o.isInstancedMesh) {
          const vc = o.geometry.attributes.position.count;
          if (vc > 150 && vc < 400) {
            const mm = new THREE.Matrix4();
            for (let i = 0; i < o.count; i++) {
              o.getMatrixAt(i, mm);
              spots.push(mm.elements[12], mm.elements[14]);
            }
          }
        } else if (o.name === "prop:fir_tree" || o.name === "prop:small_tree") {
          spots.push(o.position.x, o.position.z);
        }
      });
      if (!spots.length || !ground) return;
      const cell = 24, grid = new Map();
      for (let i = 0; i < spots.length; i += 2) {
        const key = Math.floor(spots[i] / cell) + "," + Math.floor(spots[i + 1] / cell);
        let a = grid.get(key);
        if (!a) { a = []; grid.set(key, a); }
        a.push(spots[i], spots[i + 1]);
      }
      const gp2 = ground.geometry.attributes.position;
      const gc = ground.geometry.attributes.color;
      for (let vi = 0; vi < gp2.count; vi++) {
        const x = gp2.getX(vi), z = gp2.getZ(vi);
        const kx = Math.floor(x / cell), kz = Math.floor(z / cell);
        let minD = 1e9;
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
          const a = grid.get((kx + dx) + "," + (kz + dz));
          if (!a) continue;
          for (let i = 0; i < a.length; i += 2) {
            const ddx = a[i] - x, ddz = a[i + 1] - z;
            const d = ddx * ddx + ddz * ddz;
            if (d < minD) minD = d;
          }
        }
        if (minD > 324) continue; // beyond 18 m
        const f = 0.35 + 0.65 * Math.sqrt(minD) / 18;
        gc.setXYZ(vi, gc.getX(vi) * f, gc.getY(vi) * f, gc.getZ(vi) * f);
      }
      gc.needsUpdate = true;
    })();
  }

  // Checkerboard finish line across the road at sample 0.
  function buildFinishLine(tx, tz, nx, nz, n, ty) {
    const cells = 10, rows = 2;
    const cellW = (ROAD_HALF * 2) / cells;
    const cellL = 1.6;
    // Track tangent at sample 0 (cars cross sample 0 heading +tangent).
    let fx = tx[1] - tx[n - 1], fz = tz[1] - tz[n - 1];
    const fl = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= fl; fz /= fl;
    const baseX = tx[0] - fx * cellL, baseZ = tz[0] - fz * cellL;
    const blackQ = [], whiteQ = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cells; c++) {
        const lat0 = -ROAD_HALF + c * cellW, lat1 = lat0 + cellW;
        const ax = baseX + fx * (r * cellL) + nx[0] * lat0,
              az = baseZ + fz * (r * cellL) + nz[0] * lat0,
              bx = baseX + fx * (r * cellL) + nx[0] * lat1,
              bz = baseZ + fz * (r * cellL) + nz[0] * lat1,
              cx = baseX + fx * ((r + 1) * cellL) + nx[0] * lat1,
              cz = baseZ + fz * ((r + 1) * cellL) + nz[0] * lat1,
              dx = baseX + fx * ((r + 1) * cellL) + nx[0] * lat0,
              dz = baseZ + fz * ((r + 1) * cellL) + nz[0] * lat0;
        ((r + c) % 2 ? blackQ : whiteQ).push([ax, az, bx, bz, cx, cz, dx, dz]);
      }
    }
    scene.add(quadMesh(whiteQ, ty[0] + 0.04, false,
      new THREE.MeshStandardMaterial({ color: 0xf5f5f5, roughness: 0.7 }), 0));
    scene.add(quadMesh(blackQ, ty[0] + 0.04, false,
      new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.7 }), 0));
  }

  // Painted grid marks on the start straight: "]"-style brackets (a front
  // bar with two arms trailing backwards). Fully staggered: each slot is
  // 16 m further back than the last and zig-zags ±6 m, so no two marks
  // share a depth. Pinned to the centreline. The player starts in the
  // rear slot.
  function gridSlots(tx, tz, nx, nz, ty, n) {
    let segLen = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      segLen += Math.hypot(tx[j] - tx[i], tz[j] - tz[i]);
    }
    segLen /= n;
    const mat = new THREE.MeshBasicMaterial({
      color: lin(0xe8e8e8), transparent: true, opacity: 0.8,
      toneMapped: false, side: THREE.DoubleSide });
    const frontGeo = new THREE.PlaneGeometry(5, 0.4);  // across the slot
    const armGeo = new THREE.PlaneGeometry(0.4, 4.5);  // trailing backwards
    for (let slot = 0; slot < 8; slot++) {
      // Pin to the centreline sample at this distance behind the line —
      // mirrors the engine so marks and cars stay aligned even where the
      // road curves away from the start tangent.
      const lat = ((slot % 2) - 0.5) * 12;
      const backSamples = Math.round((10 + slot * 16) / segLen);
      const bi = (n - backSamples) % n;
      const j = (bi + 1) % n;
      const dx = tx[j] - tx[bi], dz = tz[j] - tz[bi];
      const g = new THREE.Group();
      // "]" rotated onto the track: front bar + two arms extending back
      [[frontGeo, 0, 2.25], [armGeo, 2.3, 0], [armGeo, -2.3, 0]]
        .forEach(function (b) {
          const m = new THREE.Mesh(b[0], mat);
          m.rotation.x = -Math.PI / 2;
          m.position.set(b[1], 0, b[2]);
          g.add(m);
        });
      g.position.set(tx[bi] + nx[bi] * lat, ty[bi] + 0.07,
                     tz[bi] + nz[bi] * lat);
      g.rotation.y = Math.atan2(dx, dz);
      scene.add(g);
    }
  }

  // Start/finish gantry, built in code: the GLB model's banner stretches into
  // unreadable blocks when widened, and its proportions fight the road width.
  function bannerTexture() {
    const cv = document.createElement("canvas");
    cv.width = 1024; cv.height = 128;
    const g = cv.getContext("2d");
    g.fillStyle = "#12468f";
    g.fillRect(0, 0, 1024, 128);
    g.fillStyle = "#e8eef5";
    g.fillRect(0, 0, 1024, 10);
    g.fillRect(0, 118, 1024, 10);
    g.font = "900 72px system-ui, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("LARGADA", 512, 66);
    const t = new THREE.CanvasTexture(cv);
    t.encoding = THREE.sRGBEncoding;
    t.anisotropy = 4;
    return t;
  }

  function checkerTexture() {
    const cv = document.createElement("canvas");
    cv.width = 256; cv.height = 32;
    const g = cv.getContext("2d");
    for (let i = 0; i < 16; i++) {
      g.fillStyle = (i % 2) ? "#101010" : "#f2f2f2";
      g.fillRect(i * 16, 0, 16, 32);
    }
    const t = new THREE.CanvasTexture(cv);
    t.encoding = THREE.sRGBEncoding;
    return t;
  }

  function placeGantry(tx, tz, n, ty) {
    const S = 30, H = 9; // span (m) and height (m)
    const grp = new THREE.Group();
    const steel = new THREE.MeshStandardMaterial({ color: 0xaebdc9, roughness: 0.45, metalness: 0.55 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.8 });
    [-S / 2, S / 2].forEach(function (x) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.34, H, 10), steel);
      leg.position.set(x, H / 2, 0);
      leg.castShadow = true;
      grp.add(leg);
      const pad = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.35, 1.7), dark);
      pad.position.set(x, 0.17, 0);
      pad.receiveShadow = true;
      grp.add(pad);
    });
    const bannerMat = new THREE.MeshStandardMaterial({ map: bannerTexture(), roughness: 0.7 });
    // material order [+X,-X,+Y,-Y,+Z,-Z]: banner text on the two facing sides
    const banner = new THREE.Mesh(new THREE.BoxGeometry(S + 1.4, 1.6, 0.3),
      [steel, steel, steel, steel, bannerMat, bannerMat]);
    banner.position.set(0, H - 1.0, 0);
    banner.castShadow = true;
    grp.add(banner);
    const checkMat = new THREE.MeshStandardMaterial({ map: checkerTexture(), roughness: 0.7 });
    const strip = new THREE.Mesh(new THREE.PlaneGeometry(S + 1.4, 0.55), checkMat);
    strip.position.set(0, H - 2.05, 0.17);
    grp.add(strip);
    const strip2 = strip.clone();
    strip2.position.z = -0.17;
    strip2.rotation.y = Math.PI;
    grp.add(strip2);
    const fx = tx[1] - tx[n - 1], fz = tz[1] - tz[n - 1];
    grp.rotation.y = Math.atan2(fx, fz); // local +Z along the track direction
    grp.position.set(tx[0], ty[0], tz[0]);
    scene.add(grp);
  }

  // ---------- procedural trees ----------
  // Store-bought low-poly trees read as cheap primitives. These get unique
  // displaced geometry: tapered trunks and clustered, flat-shaded foliage
  // blobs, so silhouettes look organic instead of perfectly faceted.
  function displaceGeo(geo, amt, rnd) {
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const f = 1 + (rnd() - 0.5) * 2 * amt;
      p.setXYZ(i, p.getX(i) * f, p.getY(i) * f, p.getZ(i) * f);
    }
    return geo;
  }

  // Concatenate non-indexed geometries; computeVertexNormals on non-indexed
  // data yields flat face normals (the stylized look).
  function mergeNonIndexed(geos) {
    let total = 0;
    const parts = geos.map(function (g) {
      const n = g.index ? g.toNonIndexed() : g;
      total += n.attributes.position.count;
      return n;
    });
    const pos = new Float32Array(total * 3);
    let o = 0;
    parts.forEach(function (n) {
      pos.set(n.attributes.position.array, o);
      o += n.attributes.position.array.length;
    });
    const out = new THREE.BufferGeometry();
    out.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    out.computeVertexNormals();
    return out;
  }

  function foliageMaterial(rnd, dark) {
    return new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(
        0.24 + rnd() * 0.10, 0.40 + rnd() * 0.20,
        (dark ? 0.18 : 0.26) + rnd() * 0.12),
      roughness: 0.95, metalness: 0.0
    });
  }

  function trunkMaterial(rnd) {
    return new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(
        0.06 + rnd() * 0.04, 0.30 + rnd() * 0.15, 0.20 + rnd() * 0.10),
      roughness: 1.0, metalness: 0.0
    });
  }

  function makeBroadleafProto(rnd) {
    const g = new THREE.Group();
    const h = 3.0 + rnd() * 1.5;
    const trunk = new THREE.Mesh(
      displaceGeo(new THREE.CylinderGeometry(0.14, 0.30, h, 6), 0.12, rnd),
      trunkMaterial(rnd));
    trunk.position.y = h / 2;
    trunk.castShadow = true;
    g.add(trunk);
    const blobs = [];
    for (let b = 0; b < 4; b++) {
      const blob = displaceGeo(new THREE.IcosahedronGeometry(1.5 + rnd() * 0.9, 1), 0.28, rnd);
      blob.translate((rnd() - 0.5) * 2.2,
        h + 1.4 + (b ? (rnd() - 0.5) * 1.8 : 0.4),
        (rnd() - 0.5) * 2.2);
      blobs.push(blob);
    }
    const canopy = new THREE.Mesh(mergeNonIndexed(blobs), foliageMaterial(rnd, false));
    canopy.castShadow = true;
    g.add(canopy);
    return g;
  }

  function makeConiferProto(rnd) {
    const g = new THREE.Group();
    const h = 2.2 + rnd() * 1.2;
    const trunk = new THREE.Mesh(
      displaceGeo(new THREE.CylinderGeometry(0.10, 0.26, h, 6), 0.12, rnd),
      trunkMaterial(rnd));
    trunk.position.y = h / 2;
    trunk.castShadow = true;
    g.add(trunk);
    const tiers = [];
    for (let t = 0; t < 4; t++) {
      const f = t / 4;
      const r = 2.0 * (1 - f * 0.72) + rnd() * 0.3;
      const hh = 2.6 * (1 - f * 0.35);
      const cone = displaceGeo(new THREE.ConeGeometry(r, hh, 7), 0.16, rnd);
      cone.translate((rnd() - 0.5) * 0.35,
        h * 0.6 + t * h * 0.55 + hh * 0.25,
        (rnd() - 0.5) * 0.35);
      tiers.push(cone);
    }
    const foliage = new THREE.Mesh(mergeNonIndexed(tiers), foliageMaterial(rnd, true));
    foliage.castShadow = true;
    g.add(foliage);
    return g;
  }

  function makeBushProto(rnd) {
    const g = new THREE.Group();
    const blobs = [];
    for (let b = 0; b < 3; b++) {
      const r = 0.5 + rnd() * 0.4;
      const blob = displaceGeo(new THREE.IcosahedronGeometry(r, 1), 0.30, rnd);
      blob.translate((rnd() - 0.5) * 0.8, r * 0.7 + rnd() * 0.3, (rnd() - 0.5) * 0.8);
      blobs.push(blob);
    }
    const m = new THREE.Mesh(mergeNonIndexed(blobs), foliageMaterial(rnd, false));
    m.castShadow = true;
    g.add(m);
    return g;
  }

  function treeProtos() {
    const rnd = mulberry32(9001);
    const out = { broadleaf: [], conifer: [], bush: [] };
    for (let i = 0; i < 8; i++) out.broadleaf.push(makeBroadleafProto(rnd));
    for (let i = 0; i < 8; i++) out.conifer.push(makeConiferProto(rnd));
    for (let i = 0; i < 5; i++) out.bush.push(makeBushProto(rnd));
    return out;
  }

  // Light fencing on straights (corners get guardrails instead).
  function buildFences(tx, tz, nx, nz, n, yFn) {
    const mat = new THREE.MeshStandardMaterial({ color: 0x8f979c, roughness: 0.6, metalness: 0.5 });
    const postGeo = new THREE.BoxGeometry(0.09, 1.1, 0.09);
    const railGeo = new THREE.BoxGeometry(0.05, 0.05, 1);
    const posts = [], rails = [];
    for (let i = 0; i < n; i += 3) {
      const a = (i + n - 6) % n, b = (i + 6) % n;
      const t1x = tx[i] - tx[a], t1z = tz[i] - tz[a];
      const t2x = tx[b] - tx[i], t2z = tz[b] - tz[i];
      const turn = Math.atan2(t1x * t2z - t1z * t2x, t1x * t2x + t1z * t2z);
      if (Math.abs(turn) >= 0.12) continue;
      const j = (i + 3) % n;
      const ax = tx[j] - tx[i], az = tz[j] - tz[i];
      const lat = 20;
      const sgn = ((tx[i] + nx[i] * lat) * (tx[i] + nx[i] * lat) + (tz[i] + nz[i] * lat) * (tz[i] + nz[i] * lat)) >
                  ((tx[i] - nx[i] * lat) * (tx[i] - nx[i] * lat) + (tz[i] - nz[i] * lat) * (tz[i] - nz[i] * lat)) ? 1 : -1;
      const mx = tx[i] + nx[i] * lat * sgn, mz = tz[i] + nz[i] * lat * sgn;
      const y = yFn(mx, mz);
      posts.push({ x: mx, z: mz, y: y + 0.55 });
      rails.push({ x: mx + ax / 2, z: mz + az / 2, rot: Math.atan2(ax, az),
                   len: Math.hypot(ax, az) + 0.3, y: y + 0.95 });
    }
    if (!posts.length) return;
    const m4 = new THREE.Matrix4();
    const pm = new THREE.InstancedMesh(postGeo, mat, posts.length);
    posts.forEach(function (p, k) {
      m4.identity(); m4.setPosition(p.x, p.y, p.z); pm.setMatrixAt(k, m4);
    });
    pm.castShadow = true;
    scene.add(pm);
    const rm = new THREE.InstancedMesh(railGeo, mat, rails.length);
    rails.forEach(function (r, k) {
      m4.makeRotationY(r.rot);
      m4.scale(new THREE.Vector3(1, 1, r.len));
      m4.setPosition(r.x, r.y, r.z);
      rm.setMatrixAt(k, m4);
    });
    scene.add(rm);
  }

  // Track lighting poles on straights, arms reaching over the tarmac.
  function buildLightPoles(tx, tz, nx, nz, n, yFn) {
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x70787d, roughness: 0.5, metalness: 0.6 });
    const lampMat = new THREE.MeshStandardMaterial({
      color: 0xf5f7f0, emissive: 0xfff2c8, emissiveIntensity: 0.6 });
    for (let i = 0; i < n; i += 45) {
      const a = (i + n - 6) % n, b = (i + 6) % n;
      const t1x = tx[i] - tx[a], t1z = tz[i] - tz[a];
      const t2x = tx[b] - tx[i], t2z = tz[b] - tz[i];
      const turn = Math.atan2(t1x * t2z - t1z * t2x, t1x * t2x + t1z * t2z);
      if (Math.abs(turn) >= 0.12) continue;
      const lat = 19;
      const sgn = ((tx[i] + nx[i] * lat) * (tx[i] + nx[i] * lat) + (tz[i] + nz[i] * lat) * (tz[i] + nz[i] * lat)) >
                  ((tx[i] - nx[i] * lat) * (tx[i] - nx[i] * lat) + (tz[i] - nz[i] * lat) * (tz[i] - nz[i] * lat)) ? 1 : -1;
      const px = tx[i] + nx[i] * lat * sgn, pz = tz[i] + nz[i] * lat * sgn;
      const y = yFn(px, pz);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 7, 6), poleMat);
      pole.position.set(px, y + 3.5, pz);
      pole.castShadow = true;
      scene.add(pole);
      const arm = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.12, 0.12), poleMat);
      arm.position.set(px - nx[i] * sgn * 1.1, y + 6.9, pz - nz[i] * sgn * 1.1);
      scene.add(arm);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.18, 0.4), lampMat);
      head.position.set(px - nx[i] * sgn * 2.1, y + 6.8, pz - nz[i] * sgn * 2.1);
      scene.add(head);
    }
  }

  // r128 quirk: instanceColor only reaches the fragment shader when the
  // material sets vertexColors AND the geometry carries a color attribute
  // (a missing attribute reads as black). Seed shared geometries with 1.0
  // so per-instance tinting works as a multiplier over the base colour.
  function withWhiteColor(geo) {
    const n = geo.attributes.position.count;
    geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(n * 3).fill(1), 3));
    return geo;
  }

  // r128 has no colour management: Color(hex) stores the sRGB values as-is
  // and the sRGB output encoding lifts them again, so every "dark" hex
  // renders pale. Author colours in sRGB and convert to linear here.
  function lin(hex) { return new THREE.Color(hex).convertSRGBToLinear(); }

  // Scan-tree leaf/bark textures are very dark; under this lighting they read
  // as black silhouettes ("low poly"). Lift them at load time so the needle
  // and bark detail actually shows. Cached per source texture (shared maps).
  const _brightCache = {};
  function brightenTex(tex, gain) {
    if (!tex || !tex.image || !tex.image.width) return tex;
    if (_brightCache[tex.uuid]) return _brightCache[tex.uuid];
    const cv = document.createElement("canvas");
    cv.width = tex.image.width; cv.height = tex.image.height;
    const g = cv.getContext("2d");
    g.drawImage(tex.image, 0, 0);
    const im = g.getImageData(0, 0, cv.width, cv.height);
    const d = im.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = Math.min(255, d[i] * gain);
      d[i + 1] = Math.min(255, d[i + 1] * (gain + 0.2));
      d[i + 2] = Math.min(255, d[i + 2] * gain);
    }
    g.putImageData(im, 0, 0);
    const t2 = new THREE.CanvasTexture(cv);
    t2.wrapS = tex.wrapS; t2.wrapT = tex.wrapT;
    t2.encoding = tex.encoding;
    t2.anisotropy = 4;
    _brightCache[tex.uuid] = t2;
    return t2;
  }

  // Per-channel tint remap (same machinery as brightenTex, separate cache):
  // pushes pale grey-brown foliage toward living green.
  const _tintCache = {};
  function tintTex(tex, gr, gg, gb) {
    if (!tex || !tex.image || !tex.image.width) return tex;
    const key = tex.uuid + "|" + gr + "," + gg + "," + gb;
    if (_tintCache[key]) return _tintCache[key];
    const cv = document.createElement("canvas");
    cv.width = tex.image.width; cv.height = tex.image.height;
    const g = cv.getContext("2d");
    g.drawImage(tex.image, 0, 0);
    const im = g.getImageData(0, 0, cv.width, cv.height);
    const d = im.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = Math.min(255, d[i] * gr);
      d[i + 1] = Math.min(255, d[i + 1] * gg);
      d[i + 2] = Math.min(255, d[i + 2] * gb);
    }
    g.putImageData(im, 0, 0);
    const t2 = new THREE.CanvasTexture(cv);
    t2.wrapS = tex.wrapS; t2.wrapT = tex.wrapT;
    t2.encoding = tex.encoding;
    t2.anisotropy = 4;
    _tintCache[key] = t2;
    return t2;
  }

  // Shared instanced-forest geometries: crumpled organic shapes (plain
  // cones/blobs read as toys at any distance).
  let forestGeosCache = null;
  function forestGeos() {
    if (forestGeosCache) return forestGeosCache;
    const trunkGeo = new THREE.CylinderGeometry(0.22, 0.4, 3.2, 5);
    const coniferGeo = (function () {
      const parts = [];
      const r3 = mulberry32(779);
      // Jagged bough tiers: star-shaped cross-sections (alternating radial
      // spikes) with drooping base rings read as fir boughs, not smooth
      // traffic cones, even at 100 m.
      for (let t = 0; t < 7; t++) {
        const c = new THREE.ConeGeometry(2.9 - t * 0.36, 3.4, 16);
        const p = c.attributes.position;
        for (let i = 0; i < p.count; i++) {
          const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
          const ang = Math.atan2(z, x);
          const spike = 1 + 0.35 * Math.sin(ang * 6 + t * 1.7)
            + (r3() - 0.5) * 0.22;
          const droop = y < 0 ? -0.5 * Math.abs(Math.sin(ang * 6 + t)) : 0;
          p.setXYZ(i, x * spike, y + droop, z * spike);
        }
        c.translate(0, 2.2 + t * 1.7, 0);
        parts.push(c);
      }
      return mergeNonIndexed(parts);
    })();
    // Broadleaf canopy: a cluster of crumpled blobs. One big icosahedron
    // read as a few giant faceted shards at any range; a 5-blob cluster has
    // an organic silhouette instead.
    const broadGeo = (function () {
      const parts = [];
      const r2 = mulberry32(778);
      // 8 overlapping detail-2 blobs: a packed lumpy mass. Sparse detail-1
      // blobs showed sky gaps and read as floating shards.
      for (let b = 0; b < 8; b++) {
        const g = new THREE.IcosahedronGeometry(1.5 + r2() * 0.8, 2);
        const p = g.attributes.position;
        for (let i = 0; i < p.count; i++) {
          const f = 1 + (r2() - 0.5) * 0.45;
          p.setXYZ(i, p.getX(i) * f, p.getY(i) * f * 0.85, p.getZ(i) * f);
        }
        const a = b * 2.4, rr = b === 0 ? 0 : 0.9 + r2() * 0.5;
        g.translate(Math.cos(a) * rr, (b === 0 ? 1.8 : 1.0 + r2() * 1.2),
                    Math.sin(a) * rr);
        parts.push(g);
      }
      return mergeNonIndexed(parts);
    })();
    const bushGeo = new THREE.IcosahedronGeometry(1.1, 1);
    (function () {
      const p = bushGeo.attributes.position;
      const r4 = mulberry32(781);
      for (let i = 0; i < p.count; i++) {
        const f = 1 + (r4() - 0.5) * 0.6;
        p.setXYZ(i, p.getX(i) * f, p.getY(i) * f * 0.75, p.getZ(i) * f);
      }
      bushGeo.computeVertexNormals();
    })();
    forestGeosCache = { trunkGeo: withWhiteColor(trunkGeo),
                        coniferGeo: withWhiteColor(coniferGeo),
                        broadGeo: withWhiteColor(broadGeo),
                        bushGeo: withWhiteColor(bushGeo) };
    // Bake a vertical gradient into the conifer colour attribute: shaded at
    // the trunk, lighter at the tips (instance colour still multiplies on top
    // for per-tree hue jitter).
    (function () {
      const g = forestGeosCache.coniferGeo;
      const p = g.attributes.position, ca = g.attributes.color;
      for (let i = 0; i < p.count; i++) {
        const f = 0.55 + 0.5 * Math.min(1, Math.max(0, p.getY(i) / 13));
        ca.setXYZ(i, f, f, f);
      }
    })();
    return forestGeosCache;
  }

  // Instanced background forest: horizon tree lines and mid-ground patches.
  function buildBackgroundForest(tx, tz, nx, nz, n, yFn) {
    const G = forestGeos();
    const rnd = mulberry32(777);
    const trunkMat = new THREE.MeshStandardMaterial({ color: lin(0x5d4630), roughness: 1, flatShading: true, vertexColors: true });
    const coniferMat = new THREE.MeshStandardMaterial({ color: lin(0x2c5a33), roughness: 0.95, flatShading: true, vertexColors: true });
    const broadMat = new THREE.MeshStandardMaterial({ color: lin(0x3f6b35), roughness: 0.95, flatShading: true, vertexColors: true });
    const trunks = [], confers = [], broads = [];
    for (let pc = 0; pc < 16; pc++) {
      const i0 = Math.floor(rnd() * n);
      const lat = 240 + rnd() * 620;
      const sgn = rnd() < 0.5 ? 1 : -1;
      const cx = tx[i0] + nx[i0] * lat * sgn;
      const cz = tz[i0] + nz[i0] * lat * sgn;
      const cnt = 25 + Math.floor(rnd() * 20);
      for (let k = 0; k < cnt; k++) {
        const a = rnd() * Math.PI * 2;
        const rr = (rnd() + rnd()) * 60;
        const x = cx + Math.cos(a) * rr, z = cz + Math.sin(a) * rr;
        // keep the forest off the tarmac AND well clear of the trackside:
        // toy-scale conifers at 25 m read as giant props beside the scan trees
        let d2 = Infinity;
        for (let q = 0; q < n; q += 2) {
          const dx = tx[q] - x, dz = tz[q] - z;
          const dd = dx * dx + dz * dz;
          if (dd < d2) d2 = dd;
        }
        if (d2 < 1600) continue; // 40 m
        const s = 0.7 + rnd() * 0.6;
        const rot = rnd() * Math.PI * 2;
        const y = yFn(x, z);
        trunks.push({ x, y: y + 1.6 * s, z, s, rot });
        const sx2 = s * (0.8 + rnd() * 0.4), sz2 = s * (0.8 + rnd() * 0.4);
        if (rnd() < 0.78) confers.push({ x, y, z, s, sx: sx2, sz: sz2, rot });
        else broads.push({ x, y: y + 4.4 * s, z, s, sx: sx2, sz: sz2, rot });
      }
    }
    const m4 = new THREE.Matrix4();
    fillInstances(G.trunkGeo, trunkMat, trunks, m4, null);
    fillInstances(G.coniferGeo, coniferMat, confers, m4, mulberry32(782),
      [0.26, 0.36], [0.30, 0.50], [0.60, 0.95]);
    fillInstances(G.broadGeo, broadMat, broads, m4, mulberry32(783),
      [0.24, 0.34], [0.30, 0.50], [0.60, 0.95]);
  }

  // Shared instanced-mesh filler: rotation+uniform scale+position per item,
  // optional per-instance color jitter (the single biggest "cheap look"
  // killer is every tree being the exact same shade of green).
  const _sv = new THREE.Vector3();
  const _col = new THREE.Color();
  function fillInstances(geo, mat, list, m4, colorRnd, hueRange, satRange, litRange) {
    if (!list.length) return null;
    const im = new THREE.InstancedMesh(geo, mat, list.length);
    list.forEach(function (it, k) {
      m4.makeRotationY(it.rot || 0);
      _sv.set(it.sx || it.s, it.s, it.sz || it.s);
      m4.scale(_sv);
      m4.setPosition(it.x, it.y, it.z);
      im.setMatrixAt(k, m4);
      if (colorRnd) {
        _col.setHSL(
          hueRange ? hueRange[0] + colorRnd() * (hueRange[1] - hueRange[0]) : 0.3,
          satRange ? satRange[0] + colorRnd() * (satRange[1] - satRange[0]) : 0.4,
          litRange ? litRange[0] + colorRnd() * (litRange[1] - litRange[0]) : 0.3);
        _col.convertSRGBToLinear();
        im.setColorAt(k, _col);
      }
    });
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    // Instances span kilometres; the geometry bounding sphere would cull
    // whole forests when the origin leaves the view.
    im.frustumCulled = false;
    scene.add(im);
    return im;
  }

  // Continuous distant forest walls. Real circuits sit inside a sea of
  // trees, not scattered specimens: two dense concentric belts (mid and far)
  // plus undergrowth shrubs at their feet, all instanced with per-tree hue
  // variation so the horizon reads as one dark organic mass fading into haze.
  function buildDistantForests(tx, tz, nx, nz, n, yFn) {
    const G = forestGeos();
    const rnd = mulberry32(55501);
    // Green base colours: instanceColor MULTIPLIES the material colour, so
    // a white base rendered the belts as pale paper cones.
    const coniferMat = new THREE.MeshStandardMaterial({ color: lin(0x2a5230), roughness: 0.95, flatShading: true, vertexColors: true });
    const broadMat = new THREE.MeshStandardMaterial({ color: lin(0x35602c), roughness: 0.95, flatShading: true, vertexColors: true });
    const bushMat = new THREE.MeshStandardMaterial({ color: lin(0x3c5c2c), roughness: 1.0, flatShading: true, vertexColors: true });
    const confers = [], broads = [], bushes = [];
    const bands = [[430, 1050], [850, 1650]];
    bands.forEach(function (band, bi) {
      for (let i = 0; i < n; i += 2) {
        const j = (i + 1) % n;
        const ax = tx[j] - tx[i], az = tz[j] - tz[i];
        const cnt = 5 + ((rnd() * 6) | 0);
        for (let k = 0; k < cnt; k++) {
          const lat = band[0] + rnd() * (band[1] - band[0]);
          const sgn = rnd() < 0.5 ? 1 : -1;
          const along = (rnd() - 0.5) * 40;
          const x = tx[i] + nx[i] * lat * sgn + ax * along;
          const z = tz[i] + nz[i] * lat * sgn + az * along;
          // The circuit is a closed loop: a lateral offset from one section
          // can land on top of another. Check distance to the WHOLE track.
          let gd2 = Infinity;
          for (let q = 0; q < n; q += 2) {
            const dx = tx[q] - x, dz = tz[q] - z;
            const dd = dx * dx + dz * dz;
            if (dd < gd2) gd2 = dd;
          }
          if (gd2 < 3600) continue; // 60 m clearance
          const s = 1.4 + rnd() * 1.8 + bi * 0.5;
          const rot = rnd() * Math.PI * 2;
          const y = yFn(x, z);
          const isConifer = rnd() < 0.82;
          const sx = s * (0.8 + rnd() * 0.4), sz = s * (0.8 + rnd() * 0.4);
          if (isConifer) confers.push({ x: x, y: y, z: z, s: s, sx: sx, sz: sz, rot: rot });
          else broads.push({ x: x, y: y + 3.6 * s, z: z, s: s, sx: sx, sz: sz, rot: rot });
          // Undergrowth shrubs at the tree feet (skip some for gaps).
          if (rnd() < 0.4) {
            const bx = x + (rnd() - 0.5) * 14, bz = z + (rnd() - 0.5) * 14;
            bushes.push({ x: bx, y: yFn(bx, bz), z: bz,
                          s: 0.7 + rnd() * 1.1, rot: rnd() * Math.PI * 2 });
          }
        }
      }
    });
    const m4 = new THREE.Matrix4();
    // Dark, desaturated greens with blue-shifted lightness: distance haze
    // does the rest of the atmospheric work.
    fillInstances(G.coniferGeo, coniferMat, confers, m4, mulberry32(55502),
      [0.27, 0.36], [0.25, 0.45], [0.60, 0.95]);
    fillInstances(G.broadGeo, broadMat, broads, m4, mulberry32(55503),
      [0.22, 0.33], [0.28, 0.48], [0.60, 0.95]);
    fillInstances(G.bushGeo, bushMat, bushes, m4, mulberry32(55504),
      [0.20, 0.34], [0.28, 0.48], [0.55, 0.85]);
  }

  // Stacked tire walls on the outside of fast corners (red/white painted).
  function buildTireWalls(tx, tz, nx, nz, n, yFn) {
    const tireGeo = new THREE.TorusGeometry(0.46, 0.20, 8, 16);
    tireGeo.rotateX(Math.PI / 2);
    withWhiteColor(tireGeo);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, vertexColors: true });
    const tires = [];
    for (let i = 0; i < n; i += 2) {
      const a = (i + n - 6) % n, b = (i + 6) % n;
      const t1x = tx[i] - tx[a], t1z = tz[i] - tz[a];
      const t2x = tx[b] - tx[i], t2z = tz[b] - tz[i];
      const turn = Math.atan2(t1x * t2z - t1z * t2x, t1x * t2x + t1z * t2z);
      if (Math.abs(turn) < 0.16) continue; // corners only
      const lat = 20.5;
      const p1x = tx[i] + nx[i] * lat, p1z = tz[i] + nz[i] * lat;
      const p2x = tx[i] - nx[i] * lat, p2z = tz[i] - nz[i] * lat;
      const sgn = (p1x * p1x + p1z * p1z > p2x * p2x + p2z * p2z) ? 1 : -1;
      const mx = tx[i] + nx[i] * lat * sgn, mz = tz[i] + nz[i] * lat * sgn;
      const y = yFn(mx, mz);
      tires.push({ x: mx, y: y + 0.20, z: mz, s: 1, rot: (i % 4 < 2) ? 0 : 0, red: (i % 4) < 2 });
      tires.push({ x: mx, y: y + 0.56, z: mz, s: 1, rot: 0, red: (i % 4) >= 2 });
    }
    if (!tires.length) return;
    const m4 = new THREE.Matrix4();
    const im = new THREE.InstancedMesh(tireGeo, mat, tires.length);
    const c = new THREE.Color();
    tires.forEach(function (t, k) {
      m4.identity();
      m4.setPosition(t.x, t.y, t.z);
      im.setMatrixAt(k, m4);
      im.setColorAt(k, (t.red ? c.setHex(0xc23b2e) : c.setHex(0xe8e6e0)).convertSRGBToLinear());
    });
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.castShadow = true;
    im.frustumCulled = false;
    scene.add(im);
  }

  // Sponsor boards lining the straights: instant circuit identity.
  function adTexture(text, bg, fg) {
    const cv = document.createElement("canvas");
    cv.width = 512; cv.height = 80;
    const g = cv.getContext("2d");
    g.fillStyle = bg;
    g.fillRect(0, 0, 512, 80);
    g.fillStyle = fg;
    g.fillRect(0, 0, 512, 6);
    g.fillRect(0, 74, 512, 6);
    g.font = "800 44px system-ui, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(text, 256, 42);
    const t = new THREE.CanvasTexture(cv);
    t.encoding = THREE.sRGBEncoding;
    t.anisotropy = 4;
    return t;
  }

  function buildAdBoards(tx, tz, nx, nz, n, yFn) {
    const ADS = [
      ["WASM RACER", "#b3122e", "#ffffff"],
      ["TURBO", "#14181f", "#ffd400"],
      ["STRATA FUEL", "#0b5d2a", "#ffffff"],
      ["KLOOFEN 12", "#12468f", "#ffffff"]
    ];
    const buckets = ADS.map(function () { return []; });
    const rnd = mulberry32(31337);
    for (let i = 0; i < n; i += 5) {
      const a = (i + n - 6) % n, b = (i + 6) % n;
      const t1x = tx[i] - tx[a], t1z = tz[i] - tz[a];
      const t2x = tx[b] - tx[i], t2z = tz[b] - tz[i];
      const turn = Math.atan2(t1x * t2z - t1z * t2x, t1x * t2x + t1z * t2z);
      if (Math.abs(turn) >= 0.10) continue; // straights only
      const lat = 17.2;
      const sgn = rnd() < 0.5 ? 1 : -1;
      const mx = tx[i] + nx[i] * lat * sgn, mz = tz[i] + nz[i] * lat * sgn;
      const j = (i + 5) % n;
      const ax = tx[j] - tx[i], az = tz[j] - tz[i];
      buckets[(rnd() * ADS.length) | 0].push({
        x: mx, y: yFn(mx, mz) + 0.62, z: mz,
        rot: Math.atan2(-az, ax) + (sgn === 1 ? 0 : Math.PI),
        s: 1, sgn: sgn
      });
    }
    const m4 = new THREE.Matrix4();
    ADS.forEach(function (ad, bi) {
      const list = buckets[bi];
      if (!list.length) return;
      const geo = new THREE.PlaneGeometry(4.4, 1.1);
      const mat = new THREE.MeshStandardMaterial({
        map: adTexture(ad[0], ad[1], ad[2]),
        roughness: 0.6, side: THREE.DoubleSide });
      const im = new THREE.InstancedMesh(geo, mat, list.length);
      list.forEach(function (b, k) {
        m4.makeRotationY(b.rot);
        m4.setPosition(b.x, b.y, b.z);
        im.setMatrixAt(k, m4);
      });
      im.instanceMatrix.needsUpdate = true;
      im.frustumCulled = false;
      scene.add(im);
    });
  }

  // Farmstead: barn + silo + shed, the human-scale anchor in a field.
  function placeFarm(tx, tz, nx, nz, n, idx, yFn) {
    const grp = new THREE.Group();
    const wall = new THREE.MeshStandardMaterial({ color: 0x9a3b2e, roughness: 0.9 });
    const roofM = new THREE.MeshStandardMaterial({ color: 0x6d7377, roughness: 0.7 });
    const siloM = new THREE.MeshStandardMaterial({ color: 0xcfd3d6, roughness: 0.5, metalness: 0.4 });
    const barn = new THREE.Mesh(new THREE.BoxGeometry(12, 5, 8), wall);
    barn.position.set(0, 2.5, 0);
    grp.add(barn);
    const broof = new THREE.Mesh(new THREE.CylinderGeometry(0, 8.6, 3, 4), roofM);
    broof.rotation.y = Math.PI / 4;
    broof.scale.set(1, 1, 0.7);
    broof.position.set(0, 6.5, 0);
    grp.add(broof);
    const silo = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, 9, 10), siloM);
    silo.position.set(9, 4.5, 2);
    grp.add(silo);
    const shed = new THREE.Mesh(new THREE.BoxGeometry(6, 3, 5), roofM);
    shed.position.set(-9, 1.5, -3);
    grp.add(shed);
    grp.traverse(function (o) { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    const a = (idx + n - 1) % n, b = (idx + 1) % n;
    const fx = tx[b] - tx[a], fz = tz[b] - tz[a];
    const lat = 75;
    const sgn = ((tx[idx] + nx[idx] * lat) * (tx[idx] + nx[idx] * lat) + (tz[idx] + nz[idx] * lat) * (tz[idx] + nz[idx] * lat)) >
                ((tx[idx] - nx[idx] * lat) * (tx[idx] - nx[idx] * lat) + (tz[idx] - nz[idx] * lat) * (tz[idx] - nz[idx] * lat)) ? 1 : -1;
    grp.rotation.y = Math.atan2(fx, fz) + (sgn === 1 ? Math.PI : 0);
    const px = tx[idx] + nx[idx] * lat * sgn, pz = tz[idx] + nz[idx] * lat * sgn;
    grp.position.set(px, yFn(px, pz) - 0.1, pz);
    scene.add(grp);
  }

  // Armco guardrails on the outside of corners. "Outside" = the side farther
  // from the loop centroid, which works for any track shape.
  function buildGuardrails(tx, tz, nx, nz, n, yFn) {
    const railMat = new THREE.MeshStandardMaterial({ color: 0xb9c0c6, roughness: 0.5, metalness: 0.6 });
    const postMat = new THREE.MeshStandardMaterial({ color: 0x6d7377, roughness: 0.8 });
    const railGeo = new THREE.BoxGeometry(0.16, 0.5, 1);
    const postGeo = new THREE.BoxGeometry(0.14, 1.0, 0.14);
    const rails = [], posts = [];
    for (let i = 0; i < n; i += 2) {
      const a = (i + n - 6) % n, b = (i + 6) % n;
      const t1x = tx[i] - tx[a], t1z = tz[i] - tz[a];
      const t2x = tx[b] - tx[i], t2z = tz[b] - tz[i];
      const turn = Math.atan2(t1x * t2z - t1z * t2x, t1x * t2x + t1z * t2z);
      if (Math.abs(turn) < 0.15) continue; // straights get no rail
      const j = (i + 2) % n;
      const ax = tx[j] - tx[i], az = tz[j] - tz[i];
      const len = Math.hypot(ax, az) + 0.5;
      const lat = 17.5;
      const p1x = tx[i] + nx[i] * lat, p1z = tz[i] + nz[i] * lat;
      const p2x = tx[i] - nx[i] * lat, p2z = tz[i] - nz[i] * lat;
      const sgn = (p1x * p1x + p1z * p1z > p2x * p2x + p2z * p2z) ? 1 : -1;
      const mx = tx[i] + nx[i] * lat * sgn, mz = tz[i] + nz[i] * lat * sgn;
      rails.push({ x: mx + ax / 2, z: mz + az / 2, rot: Math.atan2(ax, az), len, y: yFn(mx, mz) + 0.55 });
      posts.push({ x: mx, z: mz, y: yFn(mx, mz) + 0.5 });
    }
    if (!rails.length) return;
    const m4 = new THREE.Matrix4();
    const railMesh = new THREE.InstancedMesh(railGeo, railMat, rails.length);
    rails.forEach(function (r, k) {
      m4.makeRotationY(r.rot);
      m4.scale(new THREE.Vector3(1, 1, r.len));
      m4.setPosition(r.x, r.y, r.z);
      railMesh.setMatrixAt(k, m4);
    });
    railMesh.castShadow = true;
    scene.add(railMesh);
    const postMesh = new THREE.InstancedMesh(postGeo, postMat, posts.length);
    posts.forEach(function (p, k) {
      m4.identity();
      m4.setPosition(p.x, p.y, p.z);
      postMesh.setMatrixAt(k, m4);
    });
    postMesh.castShadow = true;
    scene.add(postMesh);
  }

  // Procedural grandstand: stepped seating tiers + roof, outside the track at
  // the given sample, oriented so the seating faces the circuit.
  function placeGrandstand(tx, tz, nx, nz, ty, n, idx, yFn) {
    const grp = new THREE.Group();
    const conc = new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.9 });
    const seat = new THREE.MeshStandardMaterial({ color: 0x3f6fb5, roughness: 0.8 });
    const roofM = new THREE.MeshStandardMaterial({ color: 0xd8dde2, roughness: 0.6 });
    for (let t = 0; t < 4; t++) {
      const step = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.8, 30), conc);
      step.position.set(t * 2.2, 0.4 + t * 0.8, 0);
      grp.add(step);
      const row = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.35, 29), seat);
      row.position.set(t * 2.2, 0.95 + t * 0.8, 0);
      grp.add(row);
    }
    const roofPanel = new THREE.Mesh(new THREE.BoxGeometry(11, 0.3, 32), roofM);
    roofPanel.position.set(4.6, 5.4, 0);
    roofPanel.rotation.z = 0.06;
    grp.add(roofPanel);
    [-15, 15].forEach(function (pz) {
      const col = new THREE.Mesh(new THREE.BoxGeometry(0.4, 5.4, 0.4), conc);
      col.position.set(8.6, 2.7, pz);
      grp.add(col);
    });
    grp.traverse(function (o) { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    const a = (idx + n - 1) % n, b = (idx + 1) % n;
    const fx = tx[b] - tx[a], fz = tz[b] - tz[a];
    const lat = 45;
    const p1x = tx[idx] + nx[idx] * lat, p1z = tz[idx] + nz[idx] * lat;
    const p2x = tx[idx] - nx[idx] * lat, p2z = tz[idx] - nz[idx] * lat;
    const sgn = (p1x * p1x + p1z * p1z > p2x * p2x + p2z * p2z) ? 1 : -1;
    // local +X must point away from the track; it equals -n before the offset
    grp.rotation.y = Math.atan2(fx, fz) + (sgn === 1 ? Math.PI : 0);
    const px = tx[idx] + nx[idx] * lat * sgn, pz = tz[idx] + nz[idx] * lat * sgn;
    grp.position.set(px, yFn(px, pz) - 0.1, pz);
    scene.add(grp);
  }

  // Per-instance variants: Kenney canopies ship teal/cyan, so remap foliage
  // hues to natural greens with per-instance jitter; trunks (brown hues) pass.
  function makeTintVariants(template, rnd) {
    const out = [];
    for (let v = 0; v < 3; v++) {
      const c = template.clone(true);
      c.traverse(function (o) {
        if (o.isMesh && o.material && o.material.color) {
          o.material = o.material.clone();
          const hsl = { h: 0, s: 0, l: 0 };
          o.material.color.getHSL(hsl);
          if (hsl.h > 0.3 && hsl.h < 0.78 && hsl.s > 0.25) {
            // canopy: teal/cyan -> foliage green, varied per instance
            o.material.color.setHSL(
              0.24 + rnd() * 0.09,
              0.42 + rnd() * 0.2,
              0.28 + rnd() * 0.16);
          } else {
            // trunk/bark: keep hue, slight variation
            o.material.color.setHSL(
              hsl.h,
              Math.min(1, hsl.s * (0.9 + rnd() * 0.25)),
              Math.min(1, Math.max(0, hsl.l * (0.9 + rnd() * 0.25))));
          }
        }
      });
      out.push(c);
    }
    return out;
  }

  // Scatter nature templates outside the road; deterministic placement.
  // Trees are bigger than life-scale props and ~half hug the roadside so the
  // scenery reads at racing speed; the rest form a background forest.
  function scatterNature(tx, tz, nx, nz, n, yFn) {
    const rnd = mulberry32(1337);
    // Procedural protos are already ~8-10 m tall, so scales hover near 1;
    // template species (grass/rocks) keep their model-space scales.
    const SPECIES = [
      ["fir_tree", 110, 0.7, 1.0], ["small_tree", 120, 2.2, 3.0],
      ["bush", 200, 0.8, 1.4],
      ["grass_tuft_green", 260, 1.0, 1.8], ["rock", 24, 0.5, 0.9],
      ["rock_large", 16, 0.5, 0.9]
      // sandstone dropped: its stacked-ring scan model reads as a flowerpot
      // at trackside from every angle.
    ];
    // if a scan model fails to load, fall back to the procedural prototypes
    const PROTO_FALLBACK = { fir_tree: "conifer", small_tree: "broadleaf" };
    const protos = treeProtos();
    const variants = {};
    SPECIES.forEach(function (sp) {
      variants[sp[0]] = templates[sp[0]] ? makeTintVariants(templates[sp[0]], rnd)
        : (protos[PROTO_FALLBACK[sp[0]]] || null);
    });
    // Grove centres: clustered forest reads natural; uniform scatter reads plain.
    const groves = [];
    for (let gc = 0; gc < 12; gc++) {
      const gi = Math.floor(rnd() * n);
      const gl = 45 + rnd() * 95;
      const gs2 = rnd() < 0.5 ? 1 : -1;
      groves.push([tx[gi] + nx[gi] * gl * gs2, tz[gi] + nz[gi] * gl * gs2]);
    }
    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (let i = 0; i < n; i++) {
      if (tx[i] < minX) minX = tx[i];
      if (tx[i] > maxX) maxX = tx[i];
      if (tz[i] < minZ) minZ = tz[i];
      if (tz[i] > maxZ) maxZ = tz[i];
    }
    SPECIES.forEach(function (sp) {
      const name = sp[0], count = sp[1], s0 = sp[2], s1 = sp[3];
      const vs = variants[name];
      if (!vs) return;
      // clearance: tree canopies must not overhang kerbs or the tarmac
      const isTree = name === "fir_tree" || name === "small_tree";
      const clearance = isTree ? 27 : ROAD_HALF + 7;
      let made = 0, tries = 0;
      while (made < count && tries < count * 40) {
        tries++;
        let x, z;
        if (rnd() < 0.55) {
          // roadside band: offset laterally from a random track sample
          const i = Math.floor(rnd() * n);
          const lat = clearance + rnd() * 95;
          const sgn = rnd() < 0.5 ? 1 : -1;
          x = tx[i] + nx[i] * lat * sgn;
          z = tz[i] + nz[i] * lat * sgn;
        } else {
          const gr = groves[Math.floor(rnd() * groves.length)];
          x = gr[0] + (rnd() + rnd() - 1) * 70;
          z = gr[1] + (rnd() + rnd() - 1) * 70;
        }
        // reject anything clipping the road (roadside points can still cross
        // onto the tarmac on the inside of a tight corner)
        let d2 = Infinity;
        for (let i = 0; i < n; i++) {
          const dx = tx[i] - x, dz = tz[i] - z;
          const dd = dx * dx + dz * dz;
          if (dd < d2) d2 = dd;
        }
        const d = Math.sqrt(d2);
        if (d < clearance - 2 || d > 540) continue;
        const g = vs[Math.floor(rnd() * vs.length)].clone();
        g.name = "prop:" + name;
        const s = s0 + rnd() * (s1 - s0);
        // Sink rocks/sandstone so they read as outcrops, not flowerpots.
        g.position.set(x, yFn(x, z) - (name === "sandstone" ? 0.6 * s : 0.15 * s), z);
        g.scale.set(s, s, s);
        g.rotation.y = rnd() * Math.PI * 2;
        scene.add(g);
        made++;
      }
    });

    // Grass tufts hugging the kerbs for a finished trackside look.
    const tufts = variants["grass_tuft_green"];
    if (tufts) {
      for (let i = 0; i < n; i += 1) {
        const j = (i + 1) % n;
        for (let s = 0; s < 2; s++) {
          if (rnd() < 0.45) continue;
          const sgn = s ? 1 : -1;
          const lat = 16.4 + rnd() * 2.4;
          const along = (rnd() - 0.5) * 0.7;
          const x = tx[i] + nx[i] * lat * sgn + (tx[j] - tx[i]) * along;
          const z = tz[i] + nz[i] * lat * sgn + (tz[j] - tz[i]) * along;
          let d2 = Infinity;
          for (let q = 0; q < n; q += 4) {
            const dx = tx[q] - x, dz = tz[q] - z;
            const dd = dx * dx + dz * dz;
            if (dd < d2) d2 = dd;
          }
          if (Math.sqrt(d2) < 14.5) continue;
          const g = tufts[Math.floor(rnd() * tufts.length)].clone();
          g.name = "prop:grass_tuft_green";
          g.position.set(x, yFn(x, z), z);
          const sc = 1.0 + rnd() * 0.9;
          g.scale.set(sc, sc, sc);
          g.rotation.y = rnd() * Math.PI * 2;
          scene.add(g);
        }
      }
    }

    // Wildflower specks near the verges.
    const flowerProtos = [];
    for (let fi = 0; fi < 4; fi++) {
      const g = new THREE.Group();
      const head = new THREE.Mesh(new THREE.IcosahedronGeometry(0.16, 0),
        new THREE.MeshStandardMaterial({
          color: new THREE.Color().setHSL(
            [0.02, 0.13, 0.16, 0.75][fi], 0.75, 0.55),
          roughness: 0.8 }));
      head.position.y = 0.35;
      g.add(head);
      flowerProtos.push(g);
    }
    for (let fi = 0; fi < 320; fi++) {
      const i = Math.floor(rnd() * n);
      const lat = 16 + rnd() * 70;
      const sgn = rnd() < 0.5 ? 1 : -1;
      const x = tx[i] + nx[i] * lat * sgn, z = tz[i] + nz[i] * lat * sgn;
      let d2 = Infinity;
      for (let q = 0; q < n; q += 4) {
        const dx = tx[q] - x, dz = tz[q] - z;
        const dd = dx * dx + dz * dz;
        if (dd < d2) d2 = dd;
      }
      if (Math.sqrt(d2) < 15) continue;
      const g = flowerProtos[Math.floor(rnd() * flowerProtos.length)].clone();
      g.name = "prop:flower";
      g.position.set(x, yFn(x, z), z);
      const sc = 0.8 + rnd() * 0.8;
      g.scale.set(sc, sc, sc);
      scene.add(g);
    }
  }

  boot();
})();

