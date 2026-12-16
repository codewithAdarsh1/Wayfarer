import { memo, useEffect, useRef } from 'react';
import {
  AdvancedMarker,
  CollisionBehavior,
  useMap,
} from '@vis.gl/react-google-maps';
import type { LatLngLiteral, StabilizedLocationFix } from '../shared/types';
import { classifyLocationAccuracy } from '../shared/locationFilter';

type UserLocationLayerProps = {
  fix: StabilizedLocationFix | null;
  onClickMarker: () => void;
  onDragManualPin?: (nextPos: LatLngLiteral) => void;
};

/**
 * Rock-solid user location marker + accuracy uncertainty circle.
 *
 * Prevents the user dot from ever disappearing during pan/zoom/marker hover by:
 * 1. Enforcing `CollisionBehavior.REQUIRED` (never hidden by Google Maps collision detection).
 * 2. Reserving `zIndex={2000}` above all landmark, hovered, selected, and report markers.
 * 3. Storing the imperative `google.maps.Circle` in `useRef` (no React state thrashing).
 * 4. Visually differentiating coarse network/IP estimates (amber-sky uncertainty ring) from
 *    exact GPS locks and draggable manual start pins.
 */
export const UserLocationLayer = memo(function UserLocationLayer({
  fix,
  onClickMarker,
  onDragManualPin,
}: UserLocationLayerProps) {
  const map = useMap();
  const circleRef = useRef<google.maps.Circle | null>(null);
  const position = fix?.position ?? null;
  const accuracy = fix?.accuracyMeters ?? null;
  const isManual = fix?.source === 'manual';
  const heading = !isManual && typeof fix?.heading === 'number' ? fix.heading : null;
  const tier = isManual ? 'precise' : classifyLocationAccuracy(accuracy);
  const isCoarse = !isManual && tier === 'coarse';

  useEffect(() => {
    if (!map || !position || isManual || typeof google === 'undefined' || !google.maps?.Circle) {
      if (circleRef.current) {
        circleRef.current.setMap(null);
      }
      return;
    }

    // Clamp visual radius so a huge 30km IP estimate doesn't turn the whole country solid blue
    const displayRadius = Math.max(12, Math.min(3500, accuracy ?? 50));
    const fillColor = isCoarse ? '#D97706' : '#0284C7';
    const strokeColor = isCoarse ? '#B45309' : '#0369A1';

    if (!circleRef.current) {
      circleRef.current = new google.maps.Circle({
        map,
        center: position,
        radius: displayRadius,
        clickable: false,
        fillColor,
        fillOpacity: isCoarse ? 0.1 : 0.14,
        strokeColor,
        strokeOpacity: isCoarse ? 0.45 : 0.38,
        strokeWeight: isCoarse ? 1.5 : 1,
        zIndex: 10,
      });
    } else {
      circleRef.current.setOptions({
        center: position,
        radius: displayRadius,
        fillColor,
        fillOpacity: isCoarse ? 0.1 : 0.14,
        strokeColor,
        strokeOpacity: isCoarse ? 0.45 : 0.38,
        strokeWeight: isCoarse ? 1.5 : 1,
      });
      if (circleRef.current.getMap() !== map) {
        circleRef.current.setMap(map);
      }
    }
  }, [accuracy, isCoarse, isManual, map, position?.lat, position?.lng]);

  useEffect(() => {
    return () => {
      if (circleRef.current) {
        circleRef.current.setMap(null);
        circleRef.current = null;
      }
    };
  }, []);

  if (!fix || !position) return null;

  return (
    <AdvancedMarker
      position={position}
      zIndex={2000}
      collisionBehavior={CollisionBehavior.REQUIRED}
      draggable={isManual}
      title={
        isManual
          ? 'Your pinned start location (drag to fine-tune)'
          : isCoarse
            ? `Approximate network location (±${Math.round(fix.accuracyMeters)}m)`
            : `Your live GPS location (±${Math.round(fix.accuracyMeters)}m)`
      }
      onClick={onClickMarker}
      onDragEnd={(ev) => {
        if (!isManual || !onDragManualPin || !ev.latLng) return;
        const nextLat =
          typeof ev.latLng.lat === 'function' ? ev.latLng.lat() : Number(ev.latLng.lat);
        const nextLng =
          typeof ev.latLng.lng === 'function' ? ev.latLng.lng() : Number(ev.latLng.lng);
        if (Number.isFinite(nextLat) && Number.isFinite(nextLng)) {
          onDragManualPin({ lat: nextLat, lng: nextLng });
        }
      }}
    >
      <div
        data-testid="user-location-marker"
        data-source={fix.source}
        data-tier={tier}
        style={{ transform: 'translateY(50%)' }}
        className="relative flex items-center justify-center w-9 h-9 cursor-pointer select-none group"
        aria-label={
          isManual
            ? 'Your pinned start location'
            : isCoarse
              ? 'Approximate network location'
              : 'Your current GPS location'
        }
      >
        {/* Crisp compact "You" micro-label floated above without shifting anchor center */}
        <span
          aria-hidden="true"
          className={`absolute -top-4 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none tracking-tight text-white shadow-sm border border-white whitespace-nowrap pointer-events-none ${
            isManual
              ? 'bg-slate-900'
              : isCoarse
                ? 'bg-amber-600'
                : 'bg-sky-600'
          }`}
        >
          {isCoarse ? 'Approx' : 'You'}
        </span>

        {/* Heading directional cone when moving with compass data */}
        {heading !== null && (
          <span
            aria-hidden="true"
            className="absolute inset-0 flex items-start justify-center pointer-events-none transition-transform duration-300"
            style={{ transform: `rotate(${heading}deg)` }}
          >
            <span className="w-0 h-0 -mt-1 border-l-[6px] border-l-transparent border-r-[6px] border-r-transparent border-b-[11px] border-b-sky-600/85" />
          </span>
        )}

        {/* Calm outer halo */}
        <span
          aria-hidden="true"
          className={`absolute w-8 h-8 rounded-full transition-colors ${
            isCoarse
              ? 'bg-amber-500/20 border-2 border-amber-500/60'
              : isManual
                ? 'bg-teal-500/20 border-2 border-slate-900/45'
                : 'bg-sky-500/25 border-2 border-sky-500/55'
          }`}
        />

        {/* High-contrast inner core dot */}
        <span
          aria-hidden="true"
          className={`relative flex items-center justify-center w-4.5 h-4.5 rounded-full border-[2.5px] border-white shadow-md ${
            isCoarse
              ? 'bg-amber-600'
              : isManual
                ? 'bg-slate-900'
                : 'bg-sky-600'
          }`}
        >
          {isManual && (
            <span className="w-1.5 h-1.5 rounded-full bg-teal-300" />
          )}
        </span>
      </div>
    </AdvancedMarker>
  );
});
