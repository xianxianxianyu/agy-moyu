export type FlowchartNodeShape =
  | "double-circle"
  | "stadium"
  | "subroutine"
  | "cylinder"
  | "circle"
  | "hexagon"
  | "trapezoid"
  | "trapezoid-alt"
  | "parallelogram"
  | "parallelogram-alt"
  | "rect"
  | "rounded"
  | "diamond"
  | "asymmetric";

export interface FlowchartNodeInfo {
  id: string;
  label: string;
  shape: FlowchartNodeShape | null;
  open: string | null;
  close: string | null;
  hasDeclaration: boolean;
}

export function isFlowchart(source: string): boolean;
export function encodeLabel(label: string): string;
export function decodeLabel(raw: string): string;
export function getPivotNode(source: string): string | null;
export function setPivotNode(source: string, nodeId: string | null): string;
export function parseFlowchartNodes(source: string): FlowchartNodeInfo[];
export function getNodeInfo(source: string, nodeId: string): FlowchartNodeInfo | null;
export function generateNextNodeId(source: string): string;
export function updateNodeLabel(source: string, nodeId: string, newLabel: string): string;
export function addUpstreamNode(
  source: string,
  targetNodeId: string,
  label: string,
  edgeLabel?: string,
  dashed?: boolean,
): string;
export function addDownstreamNode(
  source: string,
  sourceNodeId: string,
  label: string,
  edgeLabel?: string,
  dashed?: boolean,
): string;
export function deleteNode(source: string, nodeId: string): string;
