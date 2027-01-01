import { Delaunay } from "https://cdn.jsdelivr.net/npm/d3-delaunay@6/+esm";
import polygonClipping from "https://cdn.jsdelivr.net/npm/polygon-clipping@0.15.7/+esm";

const MAX_DISTANCE_METERS = 2000;
const DISTANCE_OPTIONS = [500, 1000, 2000, 3000, 5000];
const BORDER_SIMPLIFY_TOLERANCE = 15;
const DOT_MIN_ZOOM = 11;
const LABEL_MIN_ZOOM = 10;
const AREA_FILL_OPACITY = 0.35;
const DOT_FILL_OPACITY = 0.8;

const map = L.map("map", { preferCanvas: true }).setView([-37.81, 145.7], 10);

map.createPane("points");
map.getPane("points").style.zIndex = 450;
map.createPane("labels");
map.getPane("labels").style.zIndex = 460;
map.getPane("labels").style.pointerEvents = "none";
map.createPane("border");
map.getPane("border").style.zIndex = 440;
map.getPane("border").style.pointerEvents = "none";

let areaLayer = null;

function updateDetailVisibility() {
    const zoom = map.getZoom();
    const showDots = zoom >= DOT_MIN_ZOOM;
    const showLabels = zoom >= LABEL_MIN_ZOOM;

    map.getPane("labels").style.display = showLabels ? "" : "none";
    map.getPane("points").style.display = showDots ? "" : "none";

    if (areaLayer) {
        areaLayer.setStyle({
            fillOpacity: showDots ? AREA_FILL_OPACITY : DOT_FILL_OPACITY,
        });
    }
}

map.on("zoomend", updateDetailVisibility);

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap contributors"
}).addTo(map);

Promise.all([
    fetch("points.geojson").then(r => r.json()),
    fetch("shire.geojson").then(r => r.json()),
]).then(([data, shire]) => {
    const borderLayer = L.geoJSON(shire, {
        pane: "border",
        interactive: false,
        style: {
            color: "#222",
            weight: 3,
            opacity: 0.6,
            fill: false,
        },
    }).addTo(map);

    const areaContext = createAreaContext(data.features, shire);
    const areaCache = new Map();
    let labelLayer = null;

    const updateAreas = maxDistance => {
        let result = areaCache.get(maxDistance);
        if (!result) {
            result = buildVoronoiAreas(areaContext, maxDistance);
            areaCache.set(maxDistance, result);
        }
        const { areas, labels } = result;

        if (areaLayer) {
            areaLayer.remove();
        }
        if (labelLayer) {
            labelLayer.remove();
        }

        areaLayer = L.geoJSON(areas, {
            interactive: false,
            style: feature => ({
                stroke: false,
                fillColor: feature.properties.color,
                fillOpacity: AREA_FILL_OPACITY,
            }),
        }).addTo(map);

        labelLayer = L.layerGroup(labels.map(({ lon, lat, label, color }) =>
            L.marker([lat, lon], {
                icon: L.divIcon({
                    className: "area-label-marker",
                    html: `<span class="area-label" style="border-color:${color}">${label}</span>`,
                    iconSize: [0, 0],
                }),
                interactive: false,
                keyboard: false,
                pane: "labels",
            })
        )).addTo(map);

        updateDetailVisibility();
    };

    updateAreas(MAX_DISTANCE_METERS);

    const layer = L.geoJSON(data, {
        pointToLayer: (feature, latlng) =>
            L.circleMarker(latlng, {
                radius: 4,
                fillOpacity: DOT_FILL_OPACITY,
                color: feature.properties.color,
                label: feature.properties.label,
                pane: "points",
            }),

        onEachFeature: (feature, layer) => {
            layer.bindTooltip(feature.properties.label, {
                permanent: false,
                direction: "top",
                offset: [0, -6]
            });
        }
    }).addTo(map);

    map.fitBounds(borderLayer.getBounds(), {
        padding: [20, 20],
    });

    buildLegendFromData(data);
    addDistanceControl(MAX_DISTANCE_METERS, updateAreas);
});

function createAreaContext(features, shire) {
    const seen = new Set();
    const points = [];

    for (const feature of features) {
        if (feature.geometry?.type !== "Point") continue;

        const [lon, lat] = feature.geometry.coordinates;
        const key = `${lon},${lat}`;
        if (seen.has(key)) continue;
        seen.add(key);

        points.push({
            lonLat: [lon, lat],
            color: feature.properties.color,
            label: feature.properties.label,
        });
    }

    if (points.length < 3) return null;

    let minLon = Infinity, maxLon = -Infinity;
    let minLat = Infinity, maxLat = -Infinity;
    for (const { lonLat: [lon, lat] } of points) {
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
    }

    const lon0 = (minLon + maxLon) / 2;
    const lat0 = (minLat + maxLat) / 2;
    const xScale = 111320 * Math.cos(lat0 * Math.PI / 180);
    const yScale = 111320;
    const project = ([lon, lat]) => [
        (lon - lon0) * xScale,
        (lat - lat0) * yScale,
    ];
    const unproject = ([x, y]) => [
        lon0 + x / xScale,
        lat0 + y / yScale,
    ];

    const coords = points.map(point => project(point.lonLat));

    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    for (const [x, y] of coords) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
    }

    const shireGeometry = shire.type === "Feature" ? shire.geometry : shire;
    const shireRings = shireGeometry.type === "Polygon"
        ? [shireGeometry.coordinates[0]]
        : shireGeometry.coordinates.map(polygon => polygon[0]);

    const borderRings = shireRings.map(ring =>
        closeRing(ring.map(([lon, lat]) => project([lon, lat])))
    );
    const clipBorder = borderRings.map(ring => [
        simplifyClosedRing(ring, BORDER_SIMPLIFY_TOLERANCE),
    ]);

    const pointInside = coords.map(coord =>
        borderRings.some(ring => pointInRing(coord, ring))
    );
    const pointBorderDistSq = coords.map(coord =>
        Math.min(...borderRings.map(ring => distanceSqToRing(coord, ring)))
    );

    const pad = 2 * Math.max(...DISTANCE_OPTIONS);
    const delaunay = Delaunay.from(coords);
    const voronoi = delaunay.voronoi([
        minX - pad,
        minY - pad,
        maxX + pad,
        maxY + pad,
    ]);

    return {
        points,
        coords,
        unproject,
        clipBorder,
        pointInside,
        pointBorderDistSq,
        delaunay,
        voronoi,
    };
}

function buildVoronoiAreas(context, maxDistance) {
    if (!context || maxDistance <= 0) {
        return {
            areas: { type: "FeatureCollection", features: [] },
            labels: [],
        };
    }

    const {
        points,
        coords,
        unproject,
        clipBorder,
        pointInside,
        pointBorderDistSq,
        delaunay,
        voronoi,
    } = context;

    const maxDistSq = maxDistance * maxDistance;
    const areaFeatures = [];
    const cellInfo = new Array(points.length).fill(null);

    for (let i = 0; i < points.length; i++) {
        const nearBorder = pointBorderDistSq[i] <= maxDistSq;
        if (!nearBorder && !pointInside[i]) continue;

        const cell = voronoi.cellPolygon(i);
        if (!cell || cell.length < 4) continue;

        const disk = circlePolygon(coords[i], maxDistance);
        const ring = dedupeRing(clipPolygon(cell.slice(0, -1), disk));
        if (ring.length < 3) continue;

        if (!nearBorder) {
            const info = polygonCentroid(ring);
            if (!info || info.area < 0.01) continue;

            cellInfo[i] = info;

            const lonLatRing = ring.map(unproject);
            lonLatRing.push(lonLatRing[0]);

            areaFeatures.push({
                type: "Feature",
                geometry: { type: "Polygon", coordinates: [lonLatRing] },
                properties: {
                    color: points[i].color,
                    label: points[i].label,
                },
            });
            continue;
        }

        const closedRing = ring.slice();
        closedRing.push(closedRing[0]);

        const intersection = polygonClipping.intersection(
            [[closedRing]],
            clipBorder,
        );
        if (intersection.length === 0) continue;

        let totalArea = 0;
        let cx = 0;
        let cy = 0;
        const lonLatMulti = [];

        for (const polygon of intersection) {
            const lonLatRings = [];

            for (let r = 0; r < polygon.length; r++) {
                const sourceRing = polygon[r];
                lonLatRings.push(sourceRing.map(([x, y]) => unproject([x, y])));

                if (r === 0) {
                    const info = polygonCentroid(sourceRing);
                    if (info) {
                        totalArea += info.area;
                        cx += info.centroid[0] * info.area;
                        cy += info.centroid[1] * info.area;
                    }
                }
            }

            lonLatMulti.push(lonLatRings);
        }

        if (totalArea < 0.01) continue;

        cellInfo[i] = {
            area: totalArea,
            centroid: [cx / totalArea, cy / totalArea],
        };

        areaFeatures.push({
            type: "Feature",
            geometry: { type: "MultiPolygon", coordinates: lonLatMulti },
            properties: {
                color: points[i].color,
                label: points[i].label,
            },
        });
    }

    const parent = new Int32Array(points.length);
    for (let i = 0; i < points.length; i++) parent[i] = i;

    const find = x => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };

    const union = (a, b) => {
        a = find(a);
        b = find(b);
        if (a !== b) parent[b] = a;
    };

    const maxNeighborDistanceSq = (2 * maxDistance) ** 2;
    for (let i = 0; i < points.length; i++) {
        if (!cellInfo[i]) continue;

        for (const j of delaunay.neighbors(i)) {
            if (
                j <= i ||
                !cellInfo[j] ||
                points[i].label !== points[j].label
            ) {
                continue;
            }

            const dx = coords[i][0] - coords[j][0];
            const dy = coords[i][1] - coords[j][1];
            if (dx * dx + dy * dy <= maxNeighborDistanceSq) {
                union(i, j);
            }
        }
    }

    const components = new Map();

    for (let i = 0; i < points.length; i++) {
        const info = cellInfo[i];
        if (!info) continue;

        const root = find(i);
        let component = components.get(root);
        if (!component) {
            component = {
                area: 0,
                cx: 0,
                cy: 0,
                label: points[i].label,
                color: points[i].color,
            };
            components.set(root, component);
        }

        component.area += info.area;
        component.cx += info.centroid[0] * info.area;
        component.cy += info.centroid[1] * info.area;
    }

    const labels = [];

    for (const component of components.values()) {
        if (component.area <= 0) continue;

        const [lon, lat] = unproject([
            component.cx / component.area,
            component.cy / component.area,
        ]);

        labels.push({
            lon,
            lat,
            label: component.label,
            color: component.color,
        });
    }

    return {
        areas: { type: "FeatureCollection", features: areaFeatures },
        labels,
    };
}

function circlePolygon([cx, cy], radius, segments = 48) {
    const ring = [];

    for (let i = 0; i < segments; i++) {
        const angle = (i / segments) * Math.PI * 2;
        ring.push([
            cx + radius * Math.cos(angle),
            cy + radius * Math.sin(angle),
        ]);
    }

    return ring;
}

function clipPolygon(subject, clip) {
    let output = subject;

    for (let i = 0; i < clip.length && output.length > 0; i++) {
        const a = clip[i];
        const b = clip[(i + 1) % clip.length];
        const input = output;
        output = [];

        for (let j = 0; j < input.length; j++) {
            const p = input[j];
            const q = input[(j + 1) % input.length];
            const pInside = edgeCross(a, b, p) >= 0;
            const qInside = edgeCross(a, b, q) >= 0;

            if (pInside) output.push(p);

            if (pInside !== qInside) {
                const intersection = lineIntersection(a, b, p, q);
                if (intersection) output.push(intersection);
            }
        }
    }

    return output;
}

function edgeCross(a, b, p) {
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

function lineIntersection(a, b, p, q) {
    const rX = b[0] - a[0];
    const rY = b[1] - a[1];
    const sX = q[0] - p[0];
    const sY = q[1] - p[1];
    const denom = rX * sY - rY * sX;

    if (Math.abs(denom) < 1e-12) return null;

    const t = ((p[0] - a[0]) * sY - (p[1] - a[1]) * sX) / denom;
    return [a[0] + t * rX, a[1] + t * rY];
}

function dedupeRing(ring) {
    const out = [];

    for (const p of ring) {
        const last = out[out.length - 1];
        if (
            !last ||
            Math.abs(p[0] - last[0]) > 1e-9 ||
            Math.abs(p[1] - last[1]) > 1e-9
        ) {
            out.push(p);
        }
    }

    if (out.length > 1) {
        const first = out[0];
        const last = out[out.length - 1];
        if (
            Math.abs(first[0] - last[0]) <= 1e-9 &&
            Math.abs(first[1] - last[1]) <= 1e-9
        ) {
            out.pop();
        }
    }

    return out;
}

function polygonCentroid(poly) {
    let twiceArea = 0;
    let cx = 0;
    let cy = 0;

    for (let i = 0; i < poly.length; i++) {
        const [x1, y1] = poly[i];
        const [x2, y2] = poly[(i + 1) % poly.length];
        const cross = x1 * y2 - x2 * y1;
        twiceArea += cross;
        cx += (x1 + x2) * cross;
        cy += (y1 + y2) * cross;
    }

    if (Math.abs(twiceArea) < 1e-12) return null;

    return {
        area: Math.abs(twiceArea) / 2,
        centroid: [
            cx / (3 * twiceArea),
            cy / (3 * twiceArea),
        ],
    };
}

function closeRing(ring) {
    const out = ring.slice();
    const first = out[0];
    const last = out[out.length - 1];

    if (first[0] !== last[0] || first[1] !== last[1]) {
        out.push(first);
    }

    return out;
}

function pointInRing(point, ring) {
    const [x, y] = point;
    let inside = false;

    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];

        if (
            (yi > y) !== (yj > y) &&
            x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
        ) {
            inside = !inside;
        }
    }

    return inside;
}

function distanceSqToRing(point, ring) {
    let minDistSq = Infinity;

    for (let i = 0; i < ring.length - 1; i++) {
        const distSq = distanceSqToSegment(point, ring[i], ring[i + 1]);
        if (distSq < minDistSq) minDistSq = distSq;
    }

    return minDistSq;
}

function distanceSqToSegment(point, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lengthSq = dx * dx + dy * dy;

    let t = 0;
    if (lengthSq > 0) {
        t = ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSq;
        t = Math.max(0, Math.min(1, t));
    }

    const x = a[0] + t * dx;
    const y = a[1] + t * dy;
    return (point[0] - x) ** 2 + (point[1] - y) ** 2;
}

function simplifyClosedRing(ring, tolerance) {
    const pts = ring.slice();
    const first = pts[0];
    const last = pts[pts.length - 1];

    if (first[0] === last[0] && first[1] === last[1]) {
        pts.pop();
    }

    if (pts.length <= 4) {
        return closeRing(pts);
    }

    let splitIndex = 0;
    let maxDistSq = -1;
    for (let i = 1; i < pts.length; i++) {
        const dx = pts[i][0] - pts[0][0];
        const dy = pts[i][1] - pts[0][1];
        const distSq = dx * dx + dy * dy;
        if (distSq > maxDistSq) {
            maxDistSq = distSq;
            splitIndex = i;
        }
    }

    const firstChain = simplifyPolyline(pts.slice(0, splitIndex + 1), tolerance);
    const secondChain = simplifyPolyline(
        pts.slice(splitIndex).concat([pts[0]]),
        tolerance,
    );

    return firstChain.concat(secondChain.slice(1));
}

function simplifyPolyline(pts, tolerance) {
    if (pts.length <= 2) return pts.slice();

    const keep = new Uint8Array(pts.length);
    keep[0] = 1;
    keep[pts.length - 1] = 1;

    const toleranceSq = tolerance * tolerance;
    const stack = [[0, pts.length - 1]];

    while (stack.length > 0) {
        const [a, b] = stack.pop();
        if (b <= a + 1) continue;

        const [x1, y1] = pts[a];
        const [x2, y2] = pts[b];
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lengthSq = dx * dx + dy * dy;

        let maxDistSq = -1;
        let maxIndex = -1;

        for (let i = a + 1; i < b; i++) {
            const [x0, y0] = pts[i];
            let distSq;

            if (lengthSq === 0) {
                distSq = (x0 - x1) ** 2 + (y0 - y1) ** 2;
            } else {
                const cross = (x0 - x1) * dy - (y0 - y1) * dx;
                distSq = (cross * cross) / lengthSq;
            }

            if (distSq > maxDistSq) {
                maxDistSq = distSq;
                maxIndex = i;
            }
        }

        if (maxDistSq > toleranceSq) {
            keep[maxIndex] = 1;
            stack.push([a, maxIndex], [maxIndex, b]);
        }
    }

    return pts.filter((_, i) => keep[i]);
}

function addDistanceControl(initialDistance, onChange) {
    const control = L.control({ position: "topright" });

    control.onAdd = function () {
        const div = L.DomUtil.create("div", "distance-control");
        const label = L.DomUtil.create("label", "", div);
        label.textContent = "Max distance";

        const select = L.DomUtil.create("select", "", div);
        for (const distance of DISTANCE_OPTIONS) {
            const option = L.DomUtil.create("option", "", select);
            option.value = String(distance);
            option.textContent = distance >= 1000
                ? `${distance / 1000} km`
                : `${distance} m`;
            if (distance === initialDistance) {
                option.selected = true;
            }
        }

        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.on(select, "change", () => {
            onChange(Number(select.value));
        });

        return div;
    };

    control.addTo(map);
}

function buildLegendFromData(data) {
    const mapLegend = new Map();

    const sortedFeatures = data.features
        .sort((a, b) => a.properties.label.localeCompare(b.properties.label));

    sortedFeatures.forEach(f => {
        mapLegend.set(
            f.properties.label,
            f.properties.color,
        );
    });

    const legend = L.control({ position: "bottomright" });

    legend.onAdd = function () {
        const div = L.DomUtil.create("div", "legend");
        div.innerHTML = "<strong>Legend</strong><br>";

        mapLegend.forEach((color, name) => {
            div.innerHTML += `
                <div class="legend-item">
                    <span class="legend-color" style="background:${color}"></span>
                    ${name}
                </div>`;
        });

        return div;
    };

    legend.addTo(map);
}
