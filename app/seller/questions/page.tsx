"use client";

import { toast } from "sonner";
import {
  useEffect,
  useState
} from "react";
import { useRouter } from "next/navigation";

import { auth }
from "@/lib/firebase";
import { onAuthStateChanged } from "firebase/auth";

export default function SellerQuestionsPage(){

  const router = useRouter();

  const [questions,
  setQuestions] =
  useState<any[]>([]);

  const [loading,
  setLoading] =
  useState(true);

  // Newest-first pages from app/api/seller/questions (opaque cursor).
  const [nextCursor, setNextCursor] =
  useState<string | null>(null);

  const [loadingMore, setLoadingMore] =
  useState(false);

  useEffect(()=>{

    const unsubscribe = onAuthStateChanged(auth, (user) => {

      if (!user) {
        router.push("/vendor-login");
        return;
      }

      loadQuestions();

    });

    return () => unsubscribe();

  },[router]);

 // One page of the server-side list (app/api/seller/questions): ownership
 // comes from the PRODUCT, and the public questions carry no seller uid.
 const fetchPage = async (cursor: string | null) => {
  const idToken = await auth.currentUser?.getIdToken();
  const url = cursor ? `/api/seller/questions?cursor=${encodeURIComponent(cursor)}` : "/api/seller/questions";
  const response = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(`questions ${response.status}`), { serverMessage: result?.error });
  return {
    items: (Array.isArray(result?.questions) ? result.questions : []) as any[],
    next: typeof result?.nextCursor === "string" && result?.hasMore === true ? result.nextCursor as string : null,
  };
 };

 const loadQuestions = async () => {

  try {

    const { items, next } = await fetchPage(null);

    setQuestions(items);
    setNextCursor(next);

  } catch (error: any) {

    if (error?.serverMessage) {
      toast.error(error.serverMessage);
      return;
    }

    console.log(error);
      toast.error("Couldn't load this page's data. Please check your connection and refresh to try again.");
    } finally {

    setLoading(false);

  }

};
  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const { items, next } = await fetchPage(nextCursor);
      setQuestions((prev) => {
        const have = new Set(prev.map((q) => q.id));
        return [...prev, ...items.filter((q) => !have.has(q.id))];
      });
      setNextCursor(next);
    } catch (error: any) {
      console.log(error);
      toast.error(error?.serverMessage || "Couldn't load more questions. Please try again.");
    } finally {
      setLoadingMore(false);
    }
  };

  const saveAnswer =
  async(
    id:string,
    answer:string
  )=>{

    try{

      // app/api/seller/questions/[id]/answer checks the PRODUCT is this
      // seller's before saving (a question's own vendorId is not trusted).
      const idToken = await auth.currentUser?.getIdToken();
      const response = await fetch(
        `/api/seller/questions/${encodeURIComponent(id)}/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
          body: JSON.stringify({ answer }),
        }
      );
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        alert(result?.error || "Couldn't save your answer.");
        return;
      }

      alert(
        "Answer Saved"
      );

      // Update the saved question in place, keeping the pages already loaded.
      setQuestions((prev) => prev.map((q) => (q.id === id ? { ...q, answer: answer.trim(), status: "Answered" } : q)));

    }catch(error){

      console.log(error);
      alert("Couldn't save your answer. Please check your connection and try again.");
    }

  };

  if(loading){

    return(

      <div className="
        p-10
        text-center
      ">
        Loading...
      </div>

    );

  }

  return(

    <div className="
      min-h-screen
      bg-gray-100
      p-4 md:p-6
    ">

      <div className="
        max-w-6xl
        mx-auto
      ">

        <div className="
          bg-gradient-to-r
          from-green-600
          to-blue-600
          text-white
          p-5 md:p-8
          rounded-3xl
          mb-8
        ">

          <h1 className="
            text-3xl md:text-4xl
            font-bold
          ">
            Product Questions
          </h1>

          <p>
            Answer customer questions
          </p>

        </div>

        <div className="
          space-y-6
        ">

          {questions.length === 0 && (

            <div className="
              bg-white
              p-8
              rounded-3xl
              text-center
            ">

              No Questions Found

            </div>

          )}

          {questions.map((item)=>{

            let answerText =
              item.answer || "";

            return(

              <div
                key={item.id}
                className="
                  bg-white
                  p-6
                  rounded-3xl
                  shadow
                "
              >

                <h3 className="
                  font-bold
                  text-lg break-words
                ">
                  {item.productName}
                </h3>

                <p className="
                  mt-3 break-words
                ">
                  ❓
                  {" "}
                  {item.question}
                </p>

                <p className="
                  text-sm
                  text-gray-500
                  mt-2 break-words
                ">
                  {item.customerName}
                </p>

                <textarea

                  defaultValue={
                    item.answer
                  }

                  onChange={(e)=>{

                    answerText =
                      e.target.value;

                  }}

                  placeholder="
                  Write answer..."

                  className="
                    w-full
                    border
                    rounded-xl
                    p-3
                    mt-4
                    min-h-[120px]
                  "
                />

                <button

                  onClick={()=>

                    saveAnswer(

                      item.id,

                      answerText

                    )

                  }

                  className="
                    mt-4
                    bg-green-600
                    text-white
                    px-6
                    py-3
                    rounded-xl
                  "
                >

                  Save Answer

                </button>

              </div>

            );

          })}

          {nextCursor && (
            <div className="text-center">
              <button
                onClick={loadMore}
                disabled={loadingMore}
                className="bg-white border px-6 py-3 rounded-xl shadow disabled:opacity-50"
              >
                {loadingMore ? "Loading..." : "Load more questions"}
              </button>
            </div>
          )}

        </div>

      </div>

    </div>

  );

}