use super::logic::meeting_app_for_key;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ProcessId {
    pub pid: u32,
    pub created: u64,
}

#[cfg(any(windows, test))]
pub struct ProcessNode {
    pub id: ProcessId,
    pub parent: u32,
    pub app: Option<&'static str>,
}

#[cfg(any(windows, test))]
pub fn process_owner(pid: u32, mut lookup: impl FnMut(u32) -> Option<ProcessNode>) -> Option<(ProcessId, ProcessId, &'static str)> {
    let mut process = lookup(pid)?;
    let leaf = process.id;
    let mut owner = None;
    loop {
        if let Some(app) = process.app {
            if owner.is_some_and(|(_, known)| known != app) {
                break;
            }
            owner = Some((process.id, app));
        }
        let Some(parent) = lookup(process.parent) else { break };
        // A living parent must be older. A newer holder of its PID has no relationship to this process.
        if parent.id.created >= process.id.created {
            break;
        }
        process = parent;
    }
    owner.map(|(root, app)| (leaf, root, app))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeetingProcess {
    pub id: ProcessId,
    pub root: ProcessId,
    pub app: String,
    pub input: bool,
    pub output: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeetingRoute {
    pub app: String,
    processes: Vec<MeetingProcess>,
    has_output: bool,
}

impl MeetingRoute {
    pub fn resolve(processes: &[MeetingProcess], previous: Option<&Self>) -> Option<Self> {
        let mut groups = BTreeMap::<_, Vec<_>>::new();
        for process in processes {
            if (process.input || process.output) && meeting_app_for_key(&process.app, false).is_some() {
                groups.entry(&process.app).or_default().push(process);
            }
        }
        let mut candidates = groups.into_iter().filter_map(|(app, group)| {
            let input = group.iter().any(|process| process.input);
            let outputs: Vec<_> = group.iter().copied().filter(|process| process.output).collect();
            let has_output = !outputs.is_empty();
            let selected = if !input {
                let previous = previous.filter(|route| route.app == *app && route.has_output)?;
                outputs.into_iter().filter(|process| previous.processes.iter().any(|p| p.id == process.id && p.root == process.root))
                    .collect::<Vec<_>>()
            } else if has_output {
                outputs
            } else if matches!(app.as_str(), "zoom.exe" | "wemeetapp.exe" | "webex.exe" | "ciscocollabhost.exe" | "atmgr.exe") {
                group
            } else {
                return None;
            };
            if selected.is_empty() {
                return None;
            }
            let mut processes: Vec<_> = selected.into_iter().cloned().collect();
            processes.sort_by_key(|process| process.id);
            Some(Self { app: app.clone(), processes, has_output })
        });
        let route = candidates.next()?;
        candidates.next().is_none().then_some(route)
    }

    pub fn process_ids(&self) -> Vec<ProcessId> {
        self.processes.iter().map(|process| process.id).collect()
    }

    /// WASAPI can isolate one tree. The leaf identities still matter when deciding whether muted output continued.
    pub fn target(&self) -> Option<ProcessId> {
        let root = self.processes.first()?.root;
        self.processes.iter().all(|process| process.root == root).then_some(root)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Step {
        name: String,
        processes: Vec<Process>,
        route: Option<(String, Vec<u32>)>,
    }

    #[derive(Deserialize)]
    struct Process {
        id: u32,
        app: String,
        input: bool,
        output: bool,
    }

    #[test]
    fn shared_meeting_route_cases() {
        let cases: Vec<Vec<Step>> = serde_json::from_str(include_str!("../../../../schema/fixtures/meeting-route.json")).unwrap();
        for steps in cases {
            let mut previous = None;
            for step in steps {
                let app = |name: &str| match name {
                    "messenger" => "dingtalk.exe",
                    "meeting" => "zoom.exe",
                    "browser" => "chrome.exe",
                    "player" => "player.exe",
                    _ => panic!("unmapped fixture app {name}"),
                };
                let processes: Vec<_> = step.processes.iter().map(|p| {
                    let id = ProcessId { pid: p.id, created: 1 };
                    MeetingProcess { id, root: id, app: app(&p.app).into(), input: p.input, output: p.output }
                }).collect();
                let route = MeetingRoute::resolve(&processes, previous.as_ref());
                let expected = step.route.map(|(name, ids)| (app(&name).to_string(), ids));
                assert_eq!(
                    route.as_ref().map(|r| (r.app.clone(), r.processes.iter().map(|p| p.id.pid).collect())),
                    expected, "{}", step.name
                );
                previous = route;
            }
        }
    }

    #[test]
    fn a_webview_helper_follows_its_live_meeting_parent_but_never_a_reused_parent_pid() {
        let leaf = ProcessId { pid: 41, created: 200 };
        let root = ProcessId { pid: 30, created: 100 };
        let lookup = |pid, root| match pid {
            41 => Some(ProcessNode { id: leaf, parent: 30, app: None }),
            30 => Some(ProcessNode { id: root, parent: 0, app: Some("ms-teams.exe") }),
            _ => None,
        };
        assert_eq!(process_owner(41, |pid| lookup(pid, root)), Some((leaf, root, "ms-teams.exe")));
        assert_eq!(process_owner(41, |pid| lookup(pid, ProcessId { created: 300, ..root })), None);
    }

    #[test]
    fn muted_call_does_not_follow_reused_process_id() {
        let id = ProcessId { pid: 7, created: 1 };
        let process = MeetingProcess { id, root: id, app: "zoom.exe".into(), input: true, output: true };
        let previous = MeetingRoute::resolve(&[process.clone()], None);
        let reused = ProcessId { created: 2, ..id };
        assert!(MeetingRoute::resolve(&[MeetingProcess { id: reused, root: reused, input: false, ..process }], previous.as_ref()).is_none());
    }
}
