import { useEffect, type ReactNode } from 'react';
import {
  AdvancedMarker,
  type AdvancedMarkerProps,
  useAdvancedMarkerRef,
} from '@vis.gl/react-google-maps';

type AdvancedMarkerInstance = google.maps.marker.AdvancedMarkerElement;

interface AdvancedMarkerWithRefProps extends AdvancedMarkerProps {
  children?: ReactNode;
  stopId?: string;
  onRegisterMarker?: (stopId: string, marker: AdvancedMarkerInstance | null) => void;
  onMarkerClick: (marker: AdvancedMarkerInstance | null) => void;
}

export function AdvancedMarkerWithRef({
  children,
  stopId,
  onRegisterMarker,
  onMarkerClick,
  ...advancedMarkerProps
}: AdvancedMarkerWithRefProps) {
  const [markerRef, marker] = useAdvancedMarkerRef();

  useEffect(() => {
    if (!stopId || !onRegisterMarker) return;
    onRegisterMarker(stopId, marker);
    return () => {
      onRegisterMarker(stopId, null);
    };
  }, [marker, onRegisterMarker, stopId]);

  return (
    <AdvancedMarker
      ref={markerRef}
      onClick={() => onMarkerClick(marker)}
      {...advancedMarkerProps}
    >
      {children}
    </AdvancedMarker>
  );
}
