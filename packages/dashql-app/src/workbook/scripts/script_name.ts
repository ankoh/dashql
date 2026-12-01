/// Random two-word names for new scripts.
///
/// Instead of naming every new script "script", we compose a memorable "<adjective>_<animal>" base
/// (e.g. "brave_otter") in the spirit of whimsical generated names. The two curated
/// word lists give ADJECTIVES.length * ANIMALS.length combinations, so collisions in a workbook
/// are rare; when one does occur the runtime makes the name unique with a "-2" suffix.

const ADJECTIVES: readonly string[] = [
    'amber', 'ancient', 'autumn', 'azure', 'bold', 'brave', 'breezy', 'bright',
    'brisk', 'calm', 'clever', 'cosmic', 'crimson', 'crisp', 'curious', 'daring',
    'dawn', 'deep', 'eager', 'electric', 'emerald', 'fancy', 'fearless', 'fierce',
    'fluffy', 'frosty', 'gentle', 'gilded', 'golden', 'happy', 'hidden', 'humble',
    'icy', 'indigo', 'jolly', 'keen', 'lively', 'lucid', 'lucky', 'mellow',
    'merry', 'mighty', 'misty', 'nimble', 'noble', 'patient', 'placid', 'polished',
    'proud', 'quiet', 'rapid', 'royal', 'rugged', 'rustic', 'scarlet', 'serene',
    'silent', 'silver', 'sleek', 'snowy', 'solar', 'spry', 'stellar', 'sturdy',
    'sunny', 'swift', 'tidy', 'tranquil', 'velvet', 'vivid', 'wandering', 'wise',
    'witty', 'zesty',
];

const ANIMALS: readonly string[] = [
    'badger', 'bat', 'bear', 'beaver', 'bison', 'cheetah', 'cobra', 'condor',
    'cougar', 'coyote', 'crane', 'cricket', 'dingo', 'dolphin', 'eagle', 'falcon',
    'ferret', 'finch', 'fox', 'gazelle', 'gecko', 'gibbon', 'heron', 'ibex',
    'iguana', 'impala', 'jackal', 'jaguar', 'kestrel', 'koala', 'lemur', 'leopard',
    'lynx', 'magpie', 'mantis', 'marmot', 'marten', 'meerkat', 'mole', 'moose',
    'narwhal', 'newt', 'ocelot', 'orca', 'osprey', 'otter', 'owl', 'panda',
    'panther', 'pelican', 'penguin', 'puffin', 'puma', 'quail', 'rabbit', 'raccoon',
    'raven', 'salmon', 'seal', 'shark', 'sparrow', 'stoat', 'stork', 'tapir',
    'teal', 'tiger', 'toucan', 'turtle', 'viper', 'vole', 'walrus', 'weasel',
    'wolf', 'wombat',
];

function pick(list: readonly string[], rng: () => number): string {
    return list[Math.floor(rng() * list.length)];
}

/// A random "<adjective>_<animal>" script base, the runtime makes it unique in its workbook. `rng` is injectable for
/// tests.
export function randomScriptName(rng: () => number = Math.random): string {
    return `${pick(ADJECTIVES, rng)}_${pick(ANIMALS, rng)}`;
}
