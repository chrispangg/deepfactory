import {
  AdditiveBlending,
  BoxGeometry,
  BufferAttribute,
  type BufferGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  Euler,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  type MeshLambertMaterialParameters,
  NearestFilter,
  OrthographicCamera,
  PlaneGeometry,
  Quaternion,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  type WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

/*
 * The picture has three colours. The scene is first drawn small, with how bright each pixel is, which
 * face it belongs to, and whether it takes the signal colour. A second pass turns brightness into
 * dots and draws a line wherever two faces meet.
 */

export const block = (w: number, h: number, d: number) => new BoxGeometry(w, h, d);
export const pipe = (r: number, h: number, sides = 12, top = r) => new CylinderGeometry(top, r, h, sides);

let seed = 7;
/** The same faces get the same numbers on every visit. */
const random = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

interface Placing {
  rx?: number;
  ry?: number;
  rz?: number;
  /** 1 takes the signal colour. */
  signal?: number;
  /** Fixes the face number, so that no line is drawn between parts that share it. */
  face?: number;
}

/** Collects shapes into one mesh. `tone` is how light a part is, from 0 to 1. */
export class Parts {
  private list: BufferGeometry[] = [];

  add(geometry: BufferGeometry, tone: number, x = 0, y = 0, z = 0, placing: Placing = {}) {
    const { rx = 0, ry = 0, rz = 0, signal = 0, face } = placing;
    const groups = geometry.groups.length ? geometry.groups : [{ start: 0, count: Number.POSITIVE_INFINITY }];
    const part = geometry.index ? geometry.toNonIndexed() : geometry;
    const count = part.getAttribute("position").count;
    const data = new Float32Array(count * 3);
    for (const { start, count: size } of groups) {
      const id = face ?? 0.1 + random() * 0.9;
      for (let i = start; i < Math.min(count, start + size); i++) data.set([tone, id, signal], i * 3);
    }
    part.setAttribute("ink", new BufferAttribute(data, 3));
    part.applyMatrix4(
      new Matrix4().compose(
        new Vector3(x, y, z),
        new Quaternion().setFromEuler(new Euler(rx, ry, rz)),
        new Vector3(1, 1, 1),
      ),
    );
    this.list.push(part);
    return this;
  }

  mesh<M extends MeshLambertMaterial>(material: M, { cast = true } = {}) {
    const mesh = new Mesh(mergeGeometries(this.list), material);
    mesh.castShadow = cast;
    mesh.receiveShadow = true;
    return mesh;
  }
}

export function inkMaterial(options: MeshLambertMaterialParameters = {}) {
  const material = new MeshLambertMaterial(options);
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute vec3 ink; varying vec3 vInk;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvInk = ink;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vInk;")
      .replace("#include <color_fragment>", "#include <color_fragment>\ndiffuseColor.rgb *= vInk.x;")
      .replace("#include <opaque_fragment>", "gl_FragColor = vec4(dot(outgoingLight, vec3(0.3333)), vInk.y, vInk.z, 1.0);")
      .replace("#include <tonemapping_fragment>", "")
      .replace("#include <colorspace_fragment>", "");
  };
  return material;
}

/** Something that shines by itself, so it shows in the dark. */
export const glowing = (strength: number) => inkMaterial({ emissive: "#ffffff", emissiveIntensity: strength });

/** Light you can see in the air: it only adds brightness. */
export function hazeMaterial(strength: number) {
  const uniforms = { strength: { value: strength } };
  const material = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    blending: AdditiveBlending,
    premultipliedAlpha: true,
    uniforms,
    vertexShader:
      "varying float vFade; void main() { vFade = uv.y; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader:
      "uniform float strength; varying float vFade; void main() { gl_FragColor = vec4(strength * vFade, 0.0, 0.0, 0.0); }",
  });
  return { material, strength: uniforms.strength };
}

export interface Colors {
  ink: string;
  paper: string;
  signal: string;
}

export class Printer {
  private readonly target = new WebGLRenderTarget(1, 1, { minFilter: NearestFilter, magFilter: NearestFilter });
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly scene = new Scene();
  private readonly size = { value: new Vector2() };
  /** How far the camera has moved, in pixels, so that dots stay put on the floor. */
  readonly shift = { value: new Vector2() };
  /** How much of the outlines in the dark to draw. 1 draws them whole, and less leaves a trail of dots. */
  readonly outline = { value: 1 };

  constructor(
    private readonly renderer: WebGLRenderer,
    { ink, paper, signal }: Colors,
  ) {
    // Written straight to the screen, so the colours stay in the screen's own space.
    const plain = (color: string) => ({ value: new Color().setStyle(color, "srgb-linear") });
    const material = new ShaderMaterial({
      uniforms: {
        tiles: { value: this.target.texture },
        size: this.size,
        shift: this.shift,
        outline: this.outline,
        ink: plain(ink),
        paper: plain(paper),
        signal: plain(signal),
      },
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: `
        uniform sampler2D tiles; uniform vec2 size, shift; uniform float outline; uniform vec3 ink, paper, signal;
        float dots2(vec2 p) { p = mod(p, 2.0); return p.x < 1.0 ? (p.y < 1.0 ? 0.0 : 3.0) : (p.y < 1.0 ? 2.0 : 1.0); }
        float dots(vec2 p) { return (dots2(p) * 16.0 + dots2(floor(p / 2.0)) * 4.0 + dots2(floor(p / 4.0)) + 0.5) / 64.0; }
        void main() {
          vec2 at = floor(gl_FragCoord.xy);
          vec3 here = texelFetch(tiles, ivec2(at), 0).rgb;
          vec3 right = texelFetch(tiles, ivec2(min(at + vec2(1.0, 0.0), size - 1.0)), 0).rgb;
          vec3 under = texelFetch(tiles, ivec2(max(at - vec2(0.0, 1.0), 0.0)), 0).rgb;
          float light = pow(clamp(here.r * 1.06 - 0.06, 0.0, 1.0), 0.75);
          bool isLine = abs(here.g - right.g) > 0.004 || abs(here.g - under.g) > 0.004;
          float near = max(here.r, max(right.r, under.r));
          float dot = dots(at + shift);
          // Lines are dark where there's light to see them by, and light in the dark.
          bool isLit = isLine ? near < 0.2 && dot < outline : light > dot;
          vec3 bright = here.b > 0.5 ? signal : paper;
          gl_FragColor = vec4(isLit ? bright : ink, 1.0);
        }`,
      depthTest: false,
    });
    const screen = new Mesh(new PlaneGeometry(2, 2), material);
    screen.frustumCulled = false;
    this.scene.add(screen);
  }

  setSize(width: number, height: number) {
    this.target.setSize(width, height);
    this.size.value.set(width, height);
  }

  print(scene: Scene, camera: OrthographicCamera) {
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(scene, camera);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);
  }
}
