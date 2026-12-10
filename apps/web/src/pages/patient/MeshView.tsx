/**
 * 3D view of an intraoral scan (FR-SCN-01): STL, PLY or OBJ, turned with the mouse or a finger,
 * zoomed with the wheel or a pinch. three.js is loaded only when a scan is opened.
 */
import { useEffect, useRef, useState } from 'react';
import { useApp } from '../../app-context';
import { Icon } from '../../icons';

export const MESH_FORMATS = new Set(['stl', 'ply', 'obj']);

export function MeshView({ url, format, label }: { url: string; format: string; label: string }) {
  const { t } = useApp();
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const api = useRef<{ reset: () => void; wire: (on: boolean) => void } | null>(null);
  const [wire, setWire] = useState(false);

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    (async () => {
      try {
        const THREE = await import('three');
        const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js');
        const buf = await (await fetch(url)).arrayBuffer();
        let geometry: import('three').BufferGeometry;
        let group: import('three').Object3D | null = null;
        if (format === 'stl') geometry = new (await import('three/examples/jsm/loaders/STLLoader.js')).STLLoader().parse(buf);
        else if (format === 'ply') geometry = new (await import('three/examples/jsm/loaders/PLYLoader.js')).PLYLoader().parse(buf);
        else {
          group = new (await import('three/examples/jsm/loaders/OBJLoader.js')).OBJLoader().parse(new TextDecoder().decode(buf));
          geometry = new THREE.BufferGeometry();
        }
        if (disposed || !host.current) return;
        const el = host.current;
        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
        el.appendChild(renderer.domElement);
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 5000);
        scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
        const key = new THREE.DirectionalLight(0xffffff, 1.4);
        camera.add(key); key.position.set(1, 1, 2); scene.add(camera);

        const hasColor = !!geometry.getAttribute?.('color');
        const material = new THREE.MeshStandardMaterial({ color: hasColor ? 0xffffff : 0xf1e9dc, vertexColors: hasColor, roughness: 0.55, metalness: 0.02, side: THREE.DoubleSide });
        let obj: import('three').Object3D;
        if (group) {
          group.traverse((o) => { if ((o as import('three').Mesh).isMesh) (o as import('three').Mesh).material = material; });
          obj = group;
        } else {
          // Some exports leave every facet normal at zero: work them out from the triangles instead.
          const n = geometry.getAttribute('normal');
          if (!n || (n.count && n.getX(0) === 0 && n.getY(0) === 0 && n.getZ(0) === 0)) geometry.computeVertexNormals();
          obj = new THREE.Mesh(geometry, material);
        }
        // Centre the model and fit the camera to it.
        const box = new THREE.Box3().setFromObject(obj);
        const size = box.getSize(new THREE.Vector3()).length() || 1;
        obj.position.sub(box.getCenter(new THREE.Vector3()));
        scene.add(obj);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        const reset = () => { camera.position.set(0, -size * 0.15, size * 1.35); camera.near = size / 100; camera.far = size * 20; camera.updateProjectionMatrix(); controls.target.set(0, 0, 0); controls.update(); };
        reset();

        const fit = () => { const w = el.clientWidth, h = el.clientHeight || 480; renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); };
        const ro = new ResizeObserver(fit); ro.observe(el); fit();
        let raf = 0;
        const loop = () => { controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop); };
        loop();
        api.current = { reset, wire: (on) => { material.wireframe = on; } };
        setState('ready');
        cleanup = () => { cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); geometry.dispose(); material.dispose(); renderer.dispose(); renderer.domElement.remove(); };
      } catch {
        if (!disposed) setState('error');
      }
    })();
    return () => { disposed = true; cleanup(); };
  }, [url, format]);

  return (
    <div className="mesh" role="img" aria-label={label}>
      <div ref={host} className="mesh-host" />
      {state === 'loading' && <div className="mesh-msg muted"><Icon name="tooth" size="lg" />{t('scn_loading')}</div>}
      {state === 'error' && <div className="mesh-msg muted"><Icon name="tooth" size="lg" />{t('scn_error')}</div>}
      {state === 'ready' && (
        <div className="mesh-bar">
          <button type="button" className="btn btn-sm btn-outline" onClick={() => api.current?.reset()}>{t('scn_reset')}</button>
          <label className="row caption" style={{ gap: 4 }}><input type="checkbox" checked={wire} onChange={(e) => { setWire(e.target.checked); api.current?.wire(e.target.checked); }} />{t('scn_wire')}</label>
          <span className="caption muted">{t('scn_hint')}</span>
        </div>
      )}
    </div>
  );
}
