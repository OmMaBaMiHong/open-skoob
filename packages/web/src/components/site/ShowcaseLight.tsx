import { useState } from 'react';
import { Shader, MeshGradient } from 'shaders/react';

export default function ShowcaseLight({ color }: { color: string }) {
  const [state, setState] = useState('loading');
  return <div className="sw-shader-wrap" data-shader-state={state} aria-hidden="true">
    {state !== 'unavailable' && <Shader className="sw-shader" disableTelemetry onReady={() => setState('ready')} onUnavailable={() => setState('unavailable')}>
      <MeshGradient stops={[{ color: '#f8f8f2', position: 0 }, { color, position: .38 }, { color: '#e2d8f2', position: .7 }, { color: '#e7f6bb', position: 1 }]} speed={.16} swirl={.35} colorSpace="oklab" />
    </Shader>}
  </div>;
}
