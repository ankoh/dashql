import * as dashql from './index.js';
import { loadCoreWasm } from './testing/test_fixture.js';

let dql: dashql.DashQL | null = null;
beforeAll(async () => {
    const wasmBinary = await loadCoreWasm();
    dql = await dashql.DashQL.create({ wasmBinary });
    expect(dql).not.toBeNull();
});
afterEach(async () => {
    dql!.resetUnsafe();
});


const DEFAULT_LAYOUT_CONFIG = (() => {
    const config = new dashql.buffers.profile.ProfileLayoutConfigT();
    config.levelHeight = 64.0;
    config.nodeHeight = 32.0;
    config.nodeMarginHorizontal = 20.0;
    config.nodePaddingLeft = 8.0;
    config.nodePaddingRight = 8.0;
    config.iconWidth = 14.0;
    config.iconMarginRight = 8.0;
    config.maxLabelChars = 20;
    config.widthPerLabelChar = 8.5;
    config.nodeMinWidth = 0;
    return config;
})();

// The operators are stored in post order, tests name them by their type instead of their index
type ProfileReader = dashql.buffers.profile.QueryProfile;
const typeOf = (plan: ProfileReader, operator: number) => plan.stringDictionary(plan.operators(operator)!.typeName());
const operatorOfType = (plan: ProfileReader, type: string) => {
    const operator = Array.from({ length: plan.operatorsLength() }, (_, i) => i).find(i => typeOf(plan, i) === type);
    expect(operator).toBeDefined();
    return operator!;
};
const fragmentTypes = (plan: ProfileReader, fragment: dashql.buffers.profile.ProfileFragment) =>
    Array.from({ length: fragment.operatorCount() }, (_, i) => typeOf(plan, plan.fragmentOperators(fragment.operatorsBegin() + i)!));

describe('Plan View Model', () => {
    describe('Hyper Plans', () => {
        it('invalid json should throw', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            expect(() => viewModel.loadHyperPlan("notavalidjson")).toThrow();
        });
        it('null input', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan("null");
            expect(planPtr.read().operatorsLength()).toEqual(0);
        });
        it('empty json input', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan("{}");
            expect(planPtr.read().operatorsLength()).toEqual(0);
        });
        it('parse tablescan', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan(`
                {"operator":"executiontarget","operatorId":1,"cardinality":5,"producesRows":true,"output":[{"expression":"iuref","iu":["v",["Char",25]]}],"outputNames":["r_name"],"input":{"operator":"tablescan","operatorId":2,"sqlpos":[[41,47]],"cardinality":5,"relationId":9,"schema":{"type":"sessionschema"},"values":[{"name":"r_regionkey","type":["Integer"],"iu":null},{"name":"r_name","type":["Char",25],"iu":["v",["Char",25]]},{"name":"r_comment","type":["Varchar",152],"iu":null}],"debugName":{"classification":"nonsensitive","value":"region"},"selectivity":1}}
            `);
            const planReader = planPtr.read();
            expect(planReader.operatorsLength()).toEqual(2);
            expect(planReader.rootOperatorsLength()).toEqual(1);
            expect(typeOf(planReader, planReader.rootOperators(0)!)).toEqual("executiontarget");
            expect(planReader.pipelinesLength()).toEqual(0);
            const tableScan = planReader.operators(operatorOfType(planReader, "tablescan"))!;
            const properties: Record<string, unknown> = {};
            for (let i = 0; i < tableScan.attributeCount(); ++i) {
                const attribute = planReader.attributes(tableScan.attributesBegin() + i)!;
                properties[planReader.stringDictionary(attribute.name())!] = JSON.parse(planReader.stringDictionary(attribute.valueJson())!);
            }
            expect(properties.operatorId).toEqual(2);
            expect(properties.relationId).toEqual(9);
            expect(properties.values).toHaveLength(3);
            expect(properties).not.toHaveProperty('debugName.input');
        });
        it('parses explicit pipeline membership', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan(`{
                "operator":"executiontarget","operatorId":1,
                "input":{"operator":"tablescan","operatorId":2},
                "pipelines":[{"pipelineId":10,"operators":[2,1]}]
            }`);
            const plan = planPtr.read();
            expect(plan.engine()).toEqual(dashql.buffers.profile.ProfileEngine.HYPER);
            expect(plan.pipelinesLength()).toEqual(1);
            const pipeline = plan.pipelines(0)!;
            expect(plan.stringDictionary(pipeline.engineId())).toEqual('10');
            expect(pipeline.slotCount()).toEqual(2);
            const scan = plan.slots(pipeline.slotsBegin())!;
            const target = plan.slots(pipeline.slotsBegin() + 1)!;
            expect([typeOf(plan, scan.operator()), scan.role()]).toEqual(['tablescan', dashql.buffers.profile.ProfileSlotRole.SOURCE]);
            expect([typeOf(plan, target.operator()), target.role()]).toEqual(['executiontarget', dashql.buffers.profile.ProfileSlotRole.SINK]);
            const edge = plan.operatorEdges(0)!;
            expect([typeOf(plan, edge.child()), typeOf(plan, edge.parent()), edge.slot()]).toEqual(['tablescan', 'executiontarget', pipeline.slotsBegin()]);
        });
        it('applies input events and returns the effective state', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const plan = viewModel.loadHyperPlan(`{"operator":"output","input":{"operator":"scan"}}`);
            const version = plan.read().structureVersion();
            const events = viewModel.applyEvents(JSON.stringify([
                { type: 'registerFragment', time: 1, engineId: '0' },
                { type: 'registerPipeline', time: 1, fragment: 0, slots: [{ operator: 0, role: 'source' }, { operator: 1, role: 'sink' }] },
                { type: 'updateSlot', time: 2, slot: 0, status: 'running', stats: { tuplesOut: 5 } },
            ])).read();
            // Registering repacks the structure
            expect(events.structureVersion()).toBeGreaterThan(version);
            expect(viewModel.buffer!.read().structureVersion()).toEqual(events.structureVersion());
            expect(viewModel.buffer!.read().slotsLength()).toEqual(2);

            const view = dashql.buffers.profile;
            const updates = Array.from({ length: events.eventsLength() }, (_, i) => events.events(i)!);
            const scan = updates.find(u => u.entity() === view.ProfileEntity.OPERATOR && u.index() === 0)!;
            expect(scan.status()).toEqual(view.ProfileExecutionStatus.RUNNING);
            expect(scan.stats().reported()).toEqual(view.ProfileStatsField.TUPLES_OUT);
            expect(scan.stats().tuplesOut()).toEqual(5n);

            // A late reader gets the same state as a snapshot
            const snapshot = viewModel.snapshotEvents().read();
            expect(snapshot.eventsLength()).toEqual(updates.length);
            expect(() => viewModel.applyEvents('[{"type":"updateSlot"}]')).toThrow();

            // Resetting drops the registered structure
            expect(viewModel.resetExecution().read().slotsLength()).toEqual(0);
            expect(viewModel.snapshotEvents().read().eventsLength()).toEqual(0);
        });
        it('follows the statement stats of a Trino query', () => {
            const view = dashql.buffers.profile;
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            expect(viewModel.startQuery(view.ProfileEngine.TRINO).read().fragmentsLength()).toEqual(0);
            const events = viewModel.applyTrinoStatementStats(JSON.stringify({
                state: 'RUNNING', completedSplits: 3, totalSplits: 10,
                rootStage: { stageId: '0', state: 'RUNNING', subStages: [{ stageId: '1', state: 'FINISHED' }] },
            }), 1000).read();
            // The stages are registered as fragments
            expect(viewModel.buffer!.read().fragmentsLength()).toEqual(2);
            expect(events.structureVersion()).toEqual(viewModel.buffer!.read().structureVersion());
            const updates = Array.from({ length: events.eventsLength() }, (_, i) => events.events(i)!);
            const query = updates.find(u => u.entity() === view.ProfileEntity.QUERY)!;
            expect(query.eventTime()).toEqual(1000n);
            expect([query.status(), query.stats()!.workDone(), query.stats()!.workTotal()]).toEqual([view.ProfileExecutionStatus.RUNNING, 3n, 10n]);
            expect(() => viewModel.applyTrinoStatementStats('{', 2000)).toThrow();
        });
        it('loads a Trino plan and finds its stages in the statement stats', () => {
            const profile = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const plan = profile.loadTrinoPlan(JSON.stringify({
                '0': { id: '2', name: 'Output', children: [{ id: '1', name: 'RemoteSource', descriptor: { sourceFragmentIds: '[1]' }, children: [] }] },
                '1': { id: '0', name: 'TableScan', descriptor: { table: 'tpch:tiny:nation' }, children: [] },
            })).read();
            expect(plan.engine()).toEqual(dashql.buffers.profile.ProfileEngine.TRINO);
            expect(plan.operatorsLength()).toEqual(3);
            expect(plan.fragmentsLength()).toEqual(2);
            const version = plan.structureVersion();
            const events = profile.applyTrinoStatementStats(JSON.stringify({
                state: 'RUNNING', rootStage: { stageId: '0', state: 'RUNNING', subStages: [{ stageId: '1', state: 'FINISHED' }] },
            }), 1).read();
            expect(events.structureVersion()).toEqual(version);
            expect(() => profile.loadTrinoPlan('{"operator":"scan"}')).toThrow();
        });
        it('materializes operator cross edges', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan(`{
                "operator":"unionall","operatorId":1,"input":[
                    {"operator":"join","operatorId":2,"left":{"operator":"tablescan","operatorId":3}},
                    {"operator":"tablescan","operatorId":4,"earlyProbes":[
                        {"builder":2,"attributes":[0],"type":"lookup"}
                    ]}
                ]
            }`);
            const plan = planPtr.read();
            expect(plan.operatorCrossEdgesLength()).toEqual(1);
            const edge = plan.operatorCrossEdges(0)!;
            expect(plan.operators(edge.source())!.crossEdgeCount()).toEqual(1);
        });
        it('creates fragments from federate descendants', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan(`{
                "operator":"output",
                "inputs":[{
                    "operator":"federate",
                    "inputs":[{"operator":"map","input":{"operator":"scan"}}]
                }]
            }`);
            const plan = planPtr.read();
            expect(plan.fragmentsLength()).toEqual(1);
            const fragment = plan.fragments(0)!;
            expect(typeOf(plan, fragment.rootOperator())).toEqual('federate');
            expect(fragment.hidden()).toEqual(0);
            expect(fragmentTypes(plan, fragment).sort()).toEqual(['federate', 'map', 'scan']);
        });
        it('anchors a root fragment at the execution target', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan(`{
                "operator":"executiontarget",
                "input":{"operator":"tablescan"}
            }`);
            const plan = planPtr.read();
            expect(plan.fragmentsLength()).toEqual(1);
            const fragment = plan.fragments(0)!;
            expect(typeOf(plan, fragment.rootOperator())).toEqual('executiontarget');
            expect(fragment.hidden()).toEqual(1);
            expect(fragmentTypes(plan, fragment).sort()).toEqual(['executiontarget', 'tablescan']);
        });
        it('preserves estimated and analyzed output rows', () => {
            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const planPtr = viewModel.loadHyperPlan(`{
                "operator":"executiontarget","cardinality":100,
                "input":{
                    "operator":"tablescan","estimated-rows":80,
                    "statistics":{"output-rows":0}
                }
            }`);
            const plan = planPtr.read();
            const scan = plan.operators(operatorOfType(plan, 'tablescan'))!;
            const target = plan.operators(operatorOfType(plan, 'executiontarget'))!;
            expect(scan.estimatedRows()).toEqual(80);
            expect(target.estimatedRows()).toEqual(100);

            // The analyzed rows are the execution state, 0 rows are reported rows
            const view = dashql.buffers.profile;
            const snapshot = viewModel.snapshotEvents().read();
            const scanState = Array.from({ length: snapshot.eventsLength() }, (_, i) => snapshot.events(i)!)
                .find(u => u.entity() === view.ProfileEntity.OPERATOR && u.index() === operatorOfType(plan, 'tablescan'))!;
            expect(scanState.stats().reported() & view.ProfileStatsField.TUPLES_OUT).not.toEqual(0);
            expect(scanState.stats().tuplesOut()).toEqual(0n);

            const properties: Record<string, unknown> = {};
            for (let i = 0; i < scan.attributeCount(); ++i) {
                const attribute = plan.attributes(scan.attributesBegin() + i)!;
                properties[plan.stringDictionary(attribute.name())!] = JSON.parse(plan.stringDictionary(attribute.valueJson())!);
            }
            expect(properties.statistics).toEqual({ 'output-rows': 0 });
        });
        it('lays out a loaded plan again with the other orientation', () => {
            const plan = `{
                "operator":"executiontarget","cardinality":10,
                "input":{
                    "operator":"join","cardinality":10,
                    "left":{"operator":"tablescan","cardinality":10,"debugName":{"classification":"nonsensitive","value":"orders"}},
                    "right":{"operator":"tablescan","cardinality":5,"debugName":{"classification":"nonsensitive","value":"region"}}
                }
            }`;
            const { LEFT_TO_RIGHT } = dashql.buffers.profile.ProfileLayoutOrientation;
            const leftToRight = Object.assign(new dashql.buffers.profile.ProfileLayoutConfigT(), DEFAULT_LAYOUT_CONFIG, { orientation: LEFT_TO_RIGHT });
            const rects = (ptr: dashql.FlatBufferPtr<dashql.buffers.profile.QueryProfile>) => {
                const profile = ptr.read();
                return Array.from({ length: profile.operatorsLength() }, (_, i) => profile.operators(i)!.layoutRect()!.unpack());
            };

            const viewModel = dql!.createQueryProfile(DEFAULT_LAYOUT_CONFIG);
            const topDown = rects(viewModel.loadHyperPlan(plan));
            const rotated = viewModel.relayout(leftToRight);
            expect(rotated.read().layoutConfig()!.input()!.orientation()).toEqual(LEFT_TO_RIGHT);
            expect(rects(rotated)).not.toEqual(topDown);

            // The rotated plan is laid out like a plan loaded with the other orientation
            const fresh = dql!.createQueryProfile(leftToRight);
            expect(rects(rotated)).toEqual(rects(fresh.loadHyperPlan(plan)));
        });
    });
});
