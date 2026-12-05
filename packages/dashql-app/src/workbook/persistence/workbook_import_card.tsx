import * as React from 'react';
import type * as core from '@akohn/dashql';

import * as baseStyles from '@akohn/dashql-react/components/banner_page.module.css';
import { Button, ButtonSize, ButtonVariant, IconButton } from '@akohn/dashql-react/components/button';
import { ProgressBar } from '@akohn/dashql-react/components/progress_bar';
import { IndicatorStatus, StatusIndicator } from '@akohn/dashql-react/components/status_indicator';
import { AlertIcon, XIcon } from '@akohn/dashql-react/components/symbol_icon';
import { formatBytes } from '@akohn/dashql-react/format/format';
import { CompactNavBar } from '../../app/navbar.js';
import { SetupSteps } from '../../app/setup_steps.js';
import { useAppFlavor } from '../../config/flavor_provider.js';
import type { HttpWorkbookLoadProgress, HttpWorkbookLoadResult } from './http_workbook_bundle.js';
import { importedWorkbook, importedWorkbookName } from './workbook_import_provider.js';
import * as styles from './workbook_import_card.module.css';

interface LoadingState {
    phase: 'loading';
    sourceUrl: string;
    progress: HttpWorkbookLoadProgress;
    onClose(): void;
}

interface ReadyState {
    phase: 'ready';
    result: HttpWorkbookLoadResult;
    conflictLocation: string | null;
    conflictIsNative: boolean;
    busy: boolean;
    onImport(): void;
    onReplace(): void;
    onCreateNew(): void;
    onClose(): void;
}

interface ConflictState {
    phase: 'conflict';
    workbookName: string;
    existingLocation: string;
    existingIsNative: boolean;
    scriptCount: number;
    busy: boolean;
    onReplace(): void;
    onCreateNew(): void;
    onClose(): void;
}

/// The stages of a file before the user decides: reading it, checking the archive and resolving the connections
export type WorkbookFileLoadStage = 'reading' | 'validating' | 'resolving';
export type WorkbookFileFailureStage = WorkbookFileLoadStage | 'importing';

/// The steps of the import of a workbook file, in order. The query results are a step only if the file has some.
export type WorkbookFileStep = 'read' | 'check' | 'connections' | 'results' | 'workbook';

const WORKBOOK_FILE_STEP_LABELS: Record<WorkbookFileStep, string> = {
    read: 'Read File',
    check: 'Check Archive',
    connections: 'Resolve Connections',
    results: 'Add Query Results',
    workbook: 'Save Workbook',
};

/// A step of the import of a workbook file, with a short detail such as a count
export interface WorkbookFileStepStatus {
    step: WorkbookFileStep;
    status: IndicatorStatus;
    detail?: string | null;
}

interface FileLoadingState {
    phase: 'file-loading';
    sourcePath: string;
    stage: WorkbookFileLoadStage;
    steps: WorkbookFileStepStatus[];
    fileByteCount: number | null;
    /// The workbook of the file, once the archive is checked
    preview: core.ImportPreview | null;
    onClose(): void;
}

interface FileReadyState {
    phase: 'file-ready';
    sourcePath: string;
    fileByteCount: number;
    preview: core.ImportPreview;
    steps: WorkbookFileStepStatus[];
    /// The registered workbook with the same id, the user replaces it or creates a new workbook
    conflict: { displayLocation: string; isNative: boolean } | null;
    busy: boolean;
    onImport(): void;
    onReplace(): void;
    onCreateNew(): void;
    onClose(): void;
}

interface FileErrorState {
    phase: 'file-error';
    sourcePath: string;
    fileByteCount: number | null;
    preview: core.ImportPreview | null;
    failedStage: WorkbookFileFailureStage;
    steps: WorkbookFileStepStatus[];
    errorMessage: string;
    onRetry(): void;
    onClose(): void;
}

/// A workbook file that was imported with problems the user should see before opening it
interface FileImportedState {
    phase: 'file-imported';
    sourcePath: string;
    fileByteCount: number;
    preview: core.ImportPreview;
    steps: WorkbookFileStepStatus[];
    /// What went wrong, e.g. the query results that weren't added
    warning: string;
    /// The first error behind the warning
    warningDetail: string | null;
    onOpen(): void;
    onClose(): void;
}

export type WorkbookImportCardState = LoadingState | ReadyState | ConflictState
    | FileLoadingState | FileReadyState | FileErrorState | FileImportedState;

export interface WorkbookImportCardDependencies {
    CompactNavBar: typeof CompactNavBar;
}

const DEFAULT_DEPENDENCIES: WorkbookImportCardDependencies = {
    CompactNavBar,
};

export type WorkbookImportCardProps = WorkbookImportCardState & {
    dependencies?: WorkbookImportCardDependencies;
};

export function WorkbookImportCard(props: WorkbookImportCardProps): React.ReactElement {
    const dependencies = props.dependencies ?? DEFAULT_DEPENDENCIES;
    if (props.phase === 'loading') return <LoadingCard state={props} dependencies={dependencies} />;
    if (props.phase === 'conflict') return <ConflictCard state={props} dependencies={dependencies} />;
    if (props.phase === 'file-loading') return <FileLoadingCard state={props} dependencies={dependencies} />;
    if (props.phase === 'file-ready') return <FileReadyCard state={props} dependencies={dependencies} />;
    if (props.phase === 'file-error') return <FileErrorCard state={props} dependencies={dependencies} />;
    if (props.phase === 'file-imported') return <FileImportedCard state={props} dependencies={dependencies} />;
    return <ReadyCard state={props} dependencies={dependencies} />;
}

function LoadingCard({ state, dependencies }: { state: LoadingState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    const details = progressDetails(state.progress);
    const fileProgress = state.progress.phase === 'files' ? state.progress : null;
    const percentage = fileProgress == null
        ? null
        : fileProgress.completedFileCount / fileProgress.totalFileCount * 100;
    return (
        <CardShell title="Loading Workbook" busy onClose={state.onClose} dependencies={dependencies}>
            <WorkbookSummary name={details.workbookName} facts={[state.sourceUrl]} />
            <div className={styles.status} role="status" aria-live="polite">
                <span aria-hidden="true">
                    <StatusIndicator status={IndicatorStatus.Running} width="14px" height="14px" />
                </span>
                <span>{details.status}</span>
            </div>
            {percentage != null && (
                <ProgressBar
                    progress={percentage}
                    aria-label="Workbook files loaded"
                    aria-valuetext={`${fileProgress!.completedFileCount} of ${fileProgress!.totalFileCount} files`}
                />
            )}
        </CardShell>
    );
}

function ReadyCard({ state, dependencies }: { state: ReadyState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    const { preview, listedScriptCount, loadedScriptCount, incomplete } = state.result;
    const workbook = importedWorkbook(preview);
    const scriptCount = incomplete
        ? listedScriptCount > 0 ? `${loadedScriptCount} of ${listedScriptCount}` : String(loadedScriptCount)
        : String(loadedScriptCount);
    const displayedScriptCount = incomplete && listedScriptCount > 0 ? listedScriptCount : loadedScriptCount;
    const scriptSummary = `${scriptCount} ${displayedScriptCount === 1 ? 'script' : 'scripts'}`;
    return (
        <CardShell title="Import Workbook" busy={state.busy} closeDisabled={state.busy} onClose={state.onClose}
            actions={<ImportActions busy={state.busy} conflict={state.conflictLocation != null} onImport={state.onImport} onReplace={state.onReplace} onCreateNew={state.onCreateNew} />}
            dependencies={dependencies}
        >
            <WorkbookSummary name={importedWorkbookName(preview)} facts={[workbook.metadata.originalHttpUrl, scriptSummary]} />
            {incomplete && (
                <Note kind="warning" role="status" testId="workbook-import-incomplete">
                    Some workbook files could not be loaded, the others will be imported.
                </Note>
            )}
            {state.conflictLocation != null && <ConflictNote location={state.conflictLocation} native={state.conflictIsNative} />}
        </CardShell>
    );
}

const FILE_STAGE_STATUS: Record<WorkbookFileLoadStage, string> = {
    reading: 'Reading workbook file...',
    validating: 'Checking the workbook archive...',
    resolving: 'Resolving the connections...',
};

function FileLoadingCard({ state, dependencies }: { state: FileLoadingState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    return (
        <CardShell title="Loading Workbook" busy onClose={state.onClose} dependencies={dependencies}>
            <FileSummary {...state} />
            <FileSteps steps={state.steps} />
            <div className={styles.visuallyHidden} role="status" aria-live="polite" data-testid="workbook-import-file-status" data-stage={state.stage}>
                {FILE_STAGE_STATUS[state.stage]}
            </div>
        </CardShell>
    );
}

function FileReadyCard({ state, dependencies }: { state: FileReadyState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    return (
        <CardShell
            title="Import Workbook"
            busy={state.busy}
            closeDisabled={state.busy}
            onClose={state.onClose}
            actions={<ImportActions busy={state.busy} conflict={state.conflict != null} onImport={state.onImport} onReplace={state.onReplace} onCreateNew={state.onCreateNew} />}
            dependencies={dependencies}
        >
            <FileSummary {...state} />
            <FileSteps steps={state.steps} />
            {state.conflict != null && <ConflictNote location={state.conflict.displayLocation} native={state.conflict.isNative} />}
            {state.busy ? (
                <div className={styles.visuallyHidden} role="status" aria-live="polite">Adding the workbook to DashQL...</div>
            ) : null}
        </CardShell>
    );
}

function FileImportedCard({ state, dependencies }: { state: FileImportedState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    return (
        <CardShell
            title="Workbook Imported"
            onClose={state.onClose}
            actions={<Button data-testid="workbook-import-open" autoFocus variant={ButtonVariant.Primary} onClick={state.onOpen}>Open Workbook</Button>}
            dependencies={dependencies}
        >
            <FileSummary {...state} />
            <FileSteps steps={state.steps} />
            <Note kind="warning" role="alert" testId="workbook-import-warning" detail={state.warningDetail}>{state.warning}</Note>
        </CardShell>
    );
}

function FileErrorCard({ state, dependencies }: { state: FileErrorState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    const flavor = useAppFlavor();
    const summary = state.failedStage === 'reading'
        ? `${flavor.displayName} could not read this file.`
        : state.failedStage === 'validating'
            ? `This file is not a valid ${flavor.displayName} workbook archive.`
            : state.failedStage === 'resolving'
                ? `${flavor.displayName} could not resolve the connections of this workbook.`
                : `${flavor.displayName} could not import this workbook.`;
    return (
        <CardShell
            title="Workbook Import Failed"
            onClose={state.onClose}
            actions={<Button data-testid="workbook-import-retry" autoFocus variant={ButtonVariant.Primary} onClick={state.onRetry}>Try Again</Button>}
            dependencies={dependencies}
        >
            <FileSummary {...state} />
            <FileSteps steps={state.steps} />
            <Note kind="error" role="alert" stage={state.failedStage} detail={state.errorMessage}>{summary}</Note>
        </CardShell>
    );
}

function ConflictCard({ state, dependencies }: { state: ConflictState; dependencies: WorkbookImportCardDependencies }): React.ReactElement {
    return (
        <CardShell
            title="Import Workbook"
            busy={state.busy}
            closeDisabled={state.busy}
            onClose={state.onClose}
            actions={<ImportActions busy={state.busy} conflict onImport={() => {}} onReplace={state.onReplace} onCreateNew={state.onCreateNew} />}
            dependencies={dependencies}
        >
            <WorkbookSummary name={state.workbookName} facts={[formatCount(state.scriptCount, 'script')]} />
            <ConflictNote location={state.existingLocation} native={state.existingIsNative} />
        </CardShell>
    );
}

/// Import a workbook, or replace the workbook with the same id or create a new one
function ImportActions(props: { busy: boolean; conflict: boolean; onImport(): void; onReplace(): void; onCreateNew(): void }): React.ReactElement {
    return props.conflict ? (
        <>
            <Button data-testid="workbook-import-replace" disabled={props.busy} onClick={props.onReplace}>Replace</Button>
            <Button data-testid="workbook-import-create-new" disabled={props.busy} onClick={props.onCreateNew}>Create New</Button>
        </>
    ) : (
        <Button data-testid="workbook-import-confirm" autoFocus variant={ButtonVariant.Primary} disabled={props.busy} onClick={props.onImport}>Import</Button>
    );
}

/// The name of a workbook and a line of facts about it, e.g. its source and the number of scripts
function WorkbookSummary(props: { name: string | null; facts: (string | null | undefined)[] }): React.ReactElement {
    const facts = props.facts.filter((fact): fact is string => fact != null && fact !== '');
    return (
        <div className={styles.summary} data-testid="workbook-import-summary">
            {props.name != null && <div className={styles.name}>{props.name}</div>}
            {facts.length > 0 && (
                <div className={styles.facts}>
                    {facts.map((fact, index) => <span key={index} title={fact}>{fact}</span>)}
                </div>
            )}
        </div>
    );
}

/// The summary of a workbook file: its name once the archive is checked, the file, its size and its scripts. The
/// query results are a step of their own.
function FileSummary(props: { sourcePath: string; fileByteCount: number | null; preview: core.ImportPreview | null }): React.ReactElement {
    const preview = props.preview;
    return (
        <WorkbookSummary
            name={preview != null ? importedWorkbookName(preview) : null}
            facts={[
                props.sourcePath,
                props.fileByteCount != null ? formatBytes(props.fileByteCount) : null,
                preview != null ? formatCount(preview.scriptCount, 'script') : null,
            ]}
        />
    );
}

/// The steps of the import of a workbook file, like the steps of the setup of the app
function FileSteps(props: { steps: WorkbookFileStepStatus[] }): React.ReactElement | null {
    if (props.steps.length === 0) return null;
    return (
        <div data-testid="workbook-import-steps">
            <SetupSteps steps={props.steps.map(step => ({
                key: step.step,
                label: WORKBOOK_FILE_STEP_LABELS[step.step],
                status: step.status,
                detail: step.detail,
                testId: `workbook-import-step-${step.step}`,
            }))} />
        </div>
    );
}

/// A short note below the summary, a warning or an error, with an optional detail
function Note(props: {
    kind: 'warning' | 'error';
    role: 'status' | 'alert';
    testId?: string;
    stage?: string;
    detail?: string | null;
    native?: boolean;
    children: React.ReactNode;
}): React.ReactElement {
    return (
        <div className={props.kind === 'error' ? styles.error : styles.warning} role={props.role} data-testid={props.testId}
            data-stage={props.stage} data-native={props.native || undefined}>
            <AlertIcon size={14} aria-hidden="true" />
            <div>
                <div>{props.children}</div>
                {props.detail != null && <div className={styles.noteDetail}>{props.detail}</div>}
            </div>
        </div>
    );
}

/// The workbook exists already: say where, the user replaces it or creates a new one
function ConflictNote({ location, native }: { location: string; native: boolean }): React.ReactElement {
    return (
        <Note kind="warning" role="status" testId="workbook-import-conflict" native={native}
            detail={native ? 'Replacing removes the old workbook but keeps its files.' : null}>
            This workbook exists already at <span className={styles.mono}>{location}</span>.
        </Note>
    );
}

interface ShellProps {
    title: string;
    children?: React.ReactNode;
    actions?: React.ReactNode;
    busy?: boolean;
    closeDisabled?: boolean;
    onClose?: () => void;
    dependencies: WorkbookImportCardDependencies;
}

function CardShell(props: ShellProps): React.ReactElement {
    const { CompactNavBar: NavBar } = props.dependencies;
    return (
        <div className={baseStyles.page} data-electron-drag-region>
            <NavBar />
            <main className={baseStyles.banner_and_content_container}>
                <div className={baseStyles.content_container}>
                    <section className={`${baseStyles.card} ${styles.card}`} data-testid="workbook-import-card" aria-labelledby="workbook-import-card-title" aria-busy={props.busy || undefined}>
                        <div className={baseStyles.card_header} data-electron-drag-region>
                            <div className={baseStyles.card_header_left_container}>
                                <h1 id="workbook-import-card-title" className={`${baseStyles.card_header_left_title} ${styles.title}`}>{props.title}</h1>
                            </div>
                            {props.onClose != null && (
                                <div className={baseStyles.card_header_right_container}>
                                    <IconButton data-testid="dialog-close" aria-label="Close" disabled={props.closeDisabled} size={ButtonSize.Small} variant={ButtonVariant.Invisible} onClick={props.onClose}>
                                        <XIcon size={16} />
                                    </IconButton>
                                </div>
                            )}
                        </div>
                        <div className={baseStyles.card_section}>
                            <div className={`${baseStyles.section_entries} ${styles.body}`}>{props.children}</div>
                            {props.actions != null && <div className={baseStyles.card_actions}><div className={baseStyles.card_actions_right}>{props.actions}</div></div>}
                        </div>
                    </section>
                </div>
            </main>
        </div>
    );
}

function formatCount(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function progressDetails(progress: HttpWorkbookLoadProgress): { status: string; workbookName: string | null; workbookId: string | null } {
    switch (progress.phase) {
        case 'preparing': return { status: 'Preparing workbook loader...', workbookName: null, workbookId: null };
        case 'manifest': return { status: 'Loading workbook manifest...', workbookName: null, workbookId: null };
        case 'listing': return { status: 'Discovering workbook files...', workbookName: progress.workbookName, workbookId: progress.workbookId };
        case 'files': return {
            status: progress.totalScriptCount === 0 ? 'No indexed scripts' : `Loading scripts: ${progress.completedScriptCount} of ${progress.totalScriptCount}`,
            workbookName: progress.workbookName,
            workbookId: progress.workbookId,
        };
    }
}
