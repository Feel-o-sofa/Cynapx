/**
 * Copyright (c) 2026 Cynapx Contributors
 * Licensed under the MIT License (MIT).
 * See LICENSE in the project root for license information.
 */
import { ToolDeps } from '../tool-dispatcher.js';
import { ToolHandler, ToolResult } from './_types.js';
import { requireEngine } from './_utils.js';
import { serializeGraphML, serializeDot } from '../../graph/graph-engine.js';

export const exportGraphHandler: ToolHandler = {
    async execute(args: any, deps: ToolDeps): Promise<ToolResult> {
        const ctx = deps.getContext();
        if (!ctx) {
            return { content: [{ type: 'text', text: 'Error: No active project. Run initialize_project first.' }], isError: true };
        }
        const graphEngine = requireEngine(ctx, 'graphEngine');
        const format = args.format ?? 'json';
        const graphOptions = { rootQName: args.root_qname, maxDepth: args.max_depth || 2 };

        if (format === 'json') {
            const mermaid = await graphEngine.exportToMermaid(graphOptions);
            const data = await graphEngine.getGraphData(graphOptions);
            const summary = `### Graph Export: ${args.root_qname || 'Root'}\n- Nodes: ${data.nodes.length}\n- Edges: ${data.edges.length}\n\n${mermaid}\n`;
            return { content: [{ type: "text", text: summary }] };
        } else if (format === 'graphml') {
            const data = await graphEngine.getGraphData(graphOptions);
            return { content: [{ type: 'text', text: serializeGraphML(data) }] };
        } else if (format === 'dot') {
            const data = await graphEngine.getGraphData(graphOptions);
            return { content: [{ type: 'text', text: serializeDot(data) }] };
        } else {
            return { content: [{ type: 'text', text: `Unknown format: ${format}. Supported: json, graphml, dot` }], isError: true };
        }
    }
};
