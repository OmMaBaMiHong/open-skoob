import type { AssetItem } from "../lib/api";

/** One renderer for the same deconstruction assets in the workbench and template preview. */
export function DeconstructionAssetBody({ item, fields = false, summary = true, table = true }: { item: AssetItem; fields?: boolean; summary?: boolean; table?: boolean }) {
  return <>
    {summary && item.summary && <p className="dcw-card-summary">{item.summary}</p>}
    {table && item.table && item.table.rows.length > 0 && <div className="dcw-table-wrap"><table className="dcw-table"><thead><tr>{item.table.columns.map((column, index) => <th key={index}>{column}</th>)}</tr></thead><tbody>{item.table.rows.map((row, index) => <tr key={index}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody></table></div>}
    {fields && item.fields?.map((field, index) => <div key={`${field.label}:${index}`} className="dcw-field"><span className="dcw-field-label">{field.label}</span><span className="dcw-field-value">{field.value}</span></div>)}
  </>;
}
