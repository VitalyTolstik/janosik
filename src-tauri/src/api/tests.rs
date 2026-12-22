use super::*;
use std::{
    io::{Read, Write},
    net::TcpStream,
    time::Duration,
};

fn occupied() -> ([u16; 3], Vec<TcpListener>) {
    let sockets: Vec<_> = (0..3)
        .map(|_| {
            let s = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            s.set_nonblocking(true).unwrap();
            s
        })
        .collect();
    (
        std::array::from_fn(|i| sockets[i].local_addr().unwrap().port()),
        sockets,
    )
}

fn untouched(sockets: &[TcpListener]) {
    for socket in sockets {
        assert_eq!(
            socket.accept().unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
    }
}

#[test]
fn only_address_in_use_advances_and_every_attempt_is_ipv4_loopback() {
    let mut calls = Vec::new();
    let error = first_free(API_PORTS, |addr| {
        calls.push(addr);
        Err(if addr.port() == 3847 {
            io::ErrorKind::AddrInUse
        } else {
            io::ErrorKind::PermissionDenied
        }
        .into())
    })
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(
        calls,
        [3847, 3848].map(|p| SocketAddrV4::new(Ipv4Addr::LOCALHOST, p))
    );
    let mut calls = Vec::new();
    assert!(first_free(API_PORTS, |addr| {
        calls.push(addr.port());
        Err(io::ErrorKind::AddrInUse.into())
    })
    .unwrap()
    .is_none());
    assert_eq!(calls, [3847, 3848, 3849]);
}

#[tokio::test]
async fn first_available_socket_is_held_without_any_outbound_probes() -> io::Result<()> {
    for busy in 0..=3 {
        let (ports, mut sockets) = occupied();
        sockets.truncate(busy);
        let mut asked = 0;
        let result = reserve(ports, || {
            asked += 1;
            std::future::ready(false)
        })
        .await?;
        assert_eq!(asked, usize::from(busy == 3));
        if busy == 3 {
            assert!(result.is_none());
        } else {
            let listener = result.unwrap();
            assert_eq!(listener.local_addr()?.port(), ports[busy]);
            assert_eq!(listener.local_addr()?.ip(), Ipv4Addr::LOCALHOST);
            assert!(TcpListener::bind(listener.local_addr()?).is_err());
        }
        untouched(&sockets);
    }
    Ok(())
}

#[tokio::test]
async fn retry_can_recover_after_a_port_is_released() -> io::Result<()> {
    let (ports, mut sockets) = occupied();
    let mut asked = 0;
    let listener = reserve(ports, || {
        asked += 1;
        assert_eq!(asked, 1);
        sockets.remove(1);
        std::future::ready(true)
    })
    .await?
    .unwrap();
    assert_eq!(listener.local_addr()?.port(), ports[1]);
    untouched(&sockets);
    Ok(())
}

#[tokio::test]
async fn axum_uses_the_reserved_listener_and_sessions_are_ephemeral() -> io::Result<()> {
    let mut previous = None;
    for _ in 0..2 {
        let listener = AsyncListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let addr = listener.local_addr()?;
        let dir = tempfile::tempdir()?;
        let profile = Arc::new(Profile::open(dir.path()).await.unwrap());
        let mut server = serve(listener, profile.clone())?;
        assert_eq!(server.session.port, addr.port());
        let token = &server.session.access_token;
        assert_eq!(hex::decode(token).unwrap().len(), 32);
        assert!(previous.as_ref() != Some(token));
        previous = Some(token.clone());
        let response = tokio::task::spawn_blocking(move || -> io::Result<String> {
            let timeout = Duration::from_secs(3);
            let mut socket = TcpStream::connect_timeout(&addr, timeout)?;
            socket.set_read_timeout(Some(timeout))?;
            write!(
                socket,
                "GET /not-a-route HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
            )?;
            let mut data = String::new();
            socket.read_to_string(&mut data)?;
            Ok(data)
        })
        .await??;
        assert!(response.starts_with("HTTP/1.1 401"));
        assert!(!response.contains(token));
        server.task.abort();
        let _ = (&mut server.task).await;
        Arc::into_inner(profile).unwrap().close().await;
    }
    Ok(())
}
