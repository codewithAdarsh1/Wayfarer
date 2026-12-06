import { memo, useEffect, useRef } from 'react';
import {
  AdvancedMarker,
  CollisionBehavior,
  useMap,
} from '@vis.gl/react-google-maps';
import {
  AlertTriangle,
  Construction,
  Footprints,
  Moon,
  Trees,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { PathQualityReport, PathReportCategory } from '../shared/types';
import {
  computeReportConfidence,
  isReportActive,
  PATH_REPORT_CATEGORIES,
} from '../shared/routeQuality';

type PathReportsLayerProps = {
  reports: PathQualityReport[];
  visible: boolean;
  selectedReportId: string | null;
  onSelectReport: (report: PathQualityReport) => void;
};

function CategoryIcon({ category }: { category: PathReportCategory }) {
  const cls = 'w-3 h-3 text-white';
  switch (category) {
    case 'noisy':
      return <Volume2 className={cls} aria-hidden="true" />;
    case 'crowded':
      return <Users className={cls} aria-hidden="true" />;
    case 'construction':
      return <Construction className={cls} aria-hidden="true" />;
    case 'poor_lighting':
      return <Moon className={cls} aria-hidden="true" />;
    case 'uneven':
      return <Footprints className={cls} aria-hidden="true" />;
    case 'quiet':
      return <VolumeX className={cls} aria-hidden="true" />;
    case 'shaded':
      return <Trees className={cls} aria-hidden="true" />;
    default:
      return <AlertTriangle className={cls} aria-hidden="true" />;
  }
}

export const PathReportsLayer = memo(function PathReportsLayer({
  reports,
  visible,
  selectedReportId,
  onSelectReport,
}: PathReportsLayerProps) {
  const map = useMap();
  const circlesRef = useRef<Record<string, google.maps.Circle>>({});

  const activeReports = visible ? reports.filter((r) => isReportActive(r)) : [];
  const activeKey = activeReports
    .map(
      (r) =>
        `${r.id}:${r.category}:${r.severity}:${r.radiusMeters}:${r.confirmations}:${r.clearedVotes}:${r.latitude.toFixed(5)},${r.longitude.toFixed(5)}`
    )
    .join('|');

  useEffect(() => {
    const store = circlesRef.current;
    if (!map || !visible || typeof google === 'undefined' || !google.maps?.Circle) {
      Object.values(store).forEach((c) => c.setMap(null));
      circlesRef.current = {};
      return;
    }

    const activeIds = new Set(activeReports.map((r) => r.id));
    for (const id of Object.keys(store)) {
      if (!activeIds.has(id)) {
        store[id].setMap(null);
        delete store[id];
      }
    }

    for (const rep of activeReports) {
      const meta = PATH_REPORT_CATEGORIES[rep.category];
      const conf = computeReportConfidence(rep);
      const isSelected = rep.id === selectedReportId;
      const baseOpacity = meta.polarity === 'positive' ? 0.11 : 0.12 + rep.severity * 0.03;
      const fillOpacity = Math.min(0.28, baseOpacity * (0.45 + (conf / 100) * 0.55));
      const opts: google.maps.CircleOptions = {
        center: { lat: rep.latitude, lng: rep.longitude },
        radius: rep.radiusMeters,
        clickable: false,
        fillColor: meta.colorHex,
        fillOpacity: isSelected ? Math.min(0.32, fillOpacity + 0.08) : fillOpacity,
        strokeColor: meta.colorHex,
        strokeOpacity: isSelected ? 0.85 : 0.45,
        strokeWeight: isSelected ? 2 : 1,
        zIndex: 15,
      };

      if (store[rep.id]) {
        store[rep.id].setOptions(opts);
        if (store[rep.id].getMap() !== map) store[rep.id].setMap(map);
      } else {
        store[rep.id] = new google.maps.Circle({ ...opts, map });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, visible, activeKey, selectedReportId]);

  useEffect(() => {
    return () => {
      Object.values(circlesRef.current).forEach((c) => c.setMap(null));
      circlesRef.current = {};
    };
  }, []);

  if (!visible || activeReports.length === 0) return null;

  return (
    <>
      {activeReports.map((report) => {
        const meta = PATH_REPORT_CATEGORIES[report.category];
        const isSelected = report.id === selectedReportId;
        const conf = computeReportConfidence(report);
        return (
          <AdvancedMarker
            key={report.id}
            position={{ lat: report.latitude, lng: report.longitude }}
            zIndex={isSelected ? 450 : 350}
            collisionBehavior={CollisionBehavior.OPTIONAL_AND_HIDES_LOWER_PRIORITY}
            title={`${meta.label} (${conf}% confidence)${report.note ? ` — ${report.note}` : ''}`}
            onClick={() => onSelectReport(report)}
          >
            <div
              data-testid={`path-report-marker-${report.id}`}
              className={`flex items-center justify-center w-6 h-6 rounded-full border-2 border-white shadow-md cursor-pointer transition-transform ${
                isSelected ? 'scale-125 ring-2 ring-slate-900/30' : 'hover:scale-110'
              }`}
              style={{ backgroundColor: meta.colorHex }}
            >
              <CategoryIcon category={report.category} />
            </div>
          </AdvancedMarker>
        );
      })}
    </>
  );
});
